//! Local Windows filesystem authority. Every pathname component is opened with
//! OPEN_REPARSE_POINT; directory handles deny delete sharing while in use.
//! Source mutations use the opened file. Renames use NtSetInformationFile with
//! a relative name and a pinned destination directory (Win32 forbids that root).
#![cfg(windows)]

use std::ffi::{c_void, OsStr, OsString};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Component, Path, PathBuf};
use std::ptr::{null, null_mut};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const READ_ATTRIBUTES: u32 = 0x80;
const READ_CONTROL: u32 = 0x20000;
const DELETE: u32 = 0x10000;
const GENERIC_READ: u32 = 0x80000000;
const GENERIC_WRITE: u32 = 0x40000000;
const SHARE_READ: u32 = 1;
const SHARE_WRITE: u32 = 2;
const OPEN_REPARSE_POINT: u32 = 0x00200000;
const BACKUP_SEMANTICS: u32 = 0x02000000;
const DIRECTORY: u32 = 0x10;
const REPARSE_POINT: u32 = 0x400;
const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
const FILE_STREAM_INFO: u32 = 7; // FILE_INFO_BY_HANDLE_CLASS::FileStreamInfo

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Identity {
    pub volume: u64,
    pub file_id: [u8; 16],
}
#[repr(C)]
struct FileIdInfo {
    volume: u64,
    id: [u8; 16],
}
#[repr(C)]
#[derive(Clone, Debug, Eq, PartialEq)]
struct BasicInfo {
    creation: i64,
    access: i64,
    write: i64,
    change: i64,
    attributes: u32,
}
#[repr(C)]
struct StandardInfo {
    allocation: i64,
    length: i64,
    links: u32,
    delete_pending: u8,
    directory: u8,
}

// FILE_STREAM_INFO with room for its variable-length UTF-16 name and additional
// entries. The API requires 8-byte alignment, even on 32-bit Windows.
#[repr(C, align(8))]
struct StreamInfo {
    next: u32,
    name_bytes: u32,
    length: i64,
    allocation: i64,
    name: [u16; 500],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(
        path: *const u16,
        access: u32,
        share: u32,
        security: *const super::windows_security::SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: *mut c_void,
    ) -> *mut c_void;
    fn GetFileInformationByHandleEx(
        file: *mut c_void,
        class: u32,
        info: *mut c_void,
        length: u32,
    ) -> i32;
    fn SetFileInformationByHandle(
        file: *mut c_void,
        class: u32,
        info: *const c_void,
        length: u32,
    ) -> i32;
    fn GetFinalPathNameByHandleW(file: *mut c_void, path: *mut u16, length: u32, flags: u32)
        -> u32;
    fn GetVolumeInformationByHandleW(
        file: *mut c_void,
        volume: *mut u16,
        volume_len: u32,
        serial: *mut u32,
        max_component: *mut u32,
        flags: *mut u32,
        fs: *mut u16,
        fs_len: u32,
    ) -> i32;
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn GetFileType(file: *mut c_void) -> u32;
}

#[repr(C)]
struct IoStatusBlock {
    status: usize,
    information: usize,
}
const FILE_RENAME_INFORMATION: u32 = 10;
#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtSetInformationFile(
        file: *mut c_void,
        status: *mut IoStatusBlock,
        info: *const c_void,
        length: u32,
        class: u32,
    ) -> i32;
    fn RtlNtStatusToDosError(status: i32) -> u32;
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}
fn conflict(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

pub(crate) fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let text: Vec<u16> = path.as_os_str().encode_wide().collect();
    if text.contains(&0) {
        return Err(invalid("NUL in Windows path"));
    }
    Ok(text.into_iter().chain(Some(0)).collect())
}

fn info<T>(file: &File, class: u32) -> io::Result<T> {
    let mut result = std::mem::MaybeUninit::<T>::zeroed();
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            class,
            result.as_mut_ptr().cast(),
            std::mem::size_of::<T>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { result.assume_init() })
}

fn require_unnamed_data_only(file: &File, length: i64) -> io::Result<()> {
    const UNNAMED: &str = "::$DATA";
    // Proof of one unnamed stream fits comfortably in this buffer. Any query
    // failure (including overflow, unsupported queries or an empty result) is
    // a refusal, not a reason to accept a partial list or try a pathname query.
    let mut streams = StreamInfo {
        next: u32::MAX,
        name_bytes: u32::MAX,
        length: -1,
        allocation: -1,
        name: [0; 500],
    };
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FILE_STREAM_INFO,
            (&mut streams as *mut StreamInfo).cast(),
            std::mem::size_of::<StreamInfo>() as u32,
        )
    } == 0
    {
        return Err(conflict(&format!(
            "cannot verify Windows file streams for mutation: {}",
            io::Error::last_os_error(),
        )));
    }
    // FILE_STREAM_INFORMATION documents both an empty name and the NTFS
    // spelling ::$DATA. Any next entry or other name is outside our envelope.
    let unnamed = streams.name_bytes == 0
        || (streams.name_bytes as usize == UNNAMED.len() * 2
            && UNNAMED
                .encode_utf16()
                .eq(streams.name[..UNNAMED.len()].iter().copied()));
    if streams.next != 0 || !unnamed {
        return Err(conflict(
            "Windows mutation requires exactly the unnamed data stream; alternate streams are not preserved",
        ));
    }
    if streams.length != length || streams.allocation < 0 {
        return Err(conflict(
            "cannot verify the Windows unnamed data stream size",
        ));
    }
    Ok(())
}

pub fn identity(file: &File) -> io::Result<Identity> {
    let value: FileIdInfo = info(file, 18)?; // FILE_ID_INFO: full 128-bit ID, including ReFS.
    Ok(Identity {
        volume: value.volume,
        file_id: value.id,
    })
}
pub fn identity_label(file: &File) -> io::Result<String> {
    let id = identity(file)?;
    let hex: String = id.file_id.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{}:{hex}", id.volume))
}

pub(crate) fn check_handle(file: &File, directory: bool) -> io::Result<()> {
    let basic: BasicInfo = info(file, 0)?;
    let standard: StandardInfo = info(file, 1)?;
    if unsafe { GetFileType(file.as_raw_handle()) } != 1
        || basic.attributes & REPARSE_POINT != 0
        || standard.delete_pending != 0
        || (basic.attributes & DIRECTORY != 0) != directory
        || (!directory && standard.links != 1)
    {
        return Err(conflict(
            "expected a local, non-reparse, single-link regular file or directory",
        ));
    }
    Ok(())
}

/// Low-level checked final component; callers must retain the ancestor chain.
pub(crate) fn open_checked(path: &Path, access: u32, share: u32) -> io::Result<File> {
    let path = wide(path)?;
    let raw = unsafe {
        CreateFileW(
            path.as_ptr(),
            access,
            share,
            null(),
            3,
            OPEN_REPARSE_POINT | BACKUP_SEMANTICS,
            null_mut(),
        )
    };
    if raw as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(raw) };
    let basic: BasicInfo = info(&file, 0)?;
    check_handle(&file, basic.attributes & DIRECTORY != 0)?;
    Ok(file)
}

pub fn final_path(file: &File) -> io::Result<PathBuf> {
    let mut buffer = vec![0u16; 32768];
    let len = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    } as usize;
    if len == 0 {
        return Err(io::Error::last_os_error());
    }
    if len >= buffer.len() {
        return Err(invalid("canonical Windows path exceeds supported length"));
    }
    buffer.truncate(len);
    Ok(PathBuf::from(OsString::from_wide(&buffer)))
}

fn validate_local_volume(directory: &File) -> io::Result<()> {
    let canonical = final_path(directory)?;
    let encoded: Vec<u16> = canonical.as_os_str().encode_wide().collect();
    // Only canonical DOS drive paths. UNC, device, volume-GUID, network shares,
    // mapped network drives and remote filesystem redirectors fail admission.
    if encoded.len() < 7
        || encoded[..4] != [92, 92, 63, 92]
        || !((encoded[4] >= 65 && encoded[4] <= 90) || (encoded[4] >= 97 && encoded[4] <= 122))
        || encoded[5..7] != [58, 92]
    {
        return Err(conflict("authority requires a canonical local drive path"));
    }
    let drive = [encoded[4], 58, 92, 0];
    if unsafe { GetDriveTypeW(drive.as_ptr()) } != 3 {
        return Err(conflict("authority requires a fixed local volume"));
    }
    let mut fs_name = [0u16; 32];
    let mut flags = 0;
    if unsafe {
        GetVolumeInformationByHandleW(
            directory.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            fs_name.as_mut_ptr(),
            fs_name.len() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let len = fs_name
        .iter()
        .position(|v| *v == 0)
        .unwrap_or(fs_name.len());
    let name = String::from_utf16_lossy(&fs_name[..len]);
    // Only NTFS/ReFS with persistent ACLs is admitted. Mutation snapshots
    // separately require FileStreamInfo to prove the stream set.
    if !matches!(name.as_str(), "NTFS" | "ReFS") || flags & 0x8 == 0 {
        return Err(conflict(
            "authority requires local NTFS/ReFS with persistent ACLs",
        ));
    }
    Ok(())
}

fn absolute_chain(path: &Path) -> io::Result<(PathBuf, Vec<File>)> {
    let absolute = std::path::absolute(path)?;
    let mut current = PathBuf::new();
    let mut held = Vec::new();
    for component in absolute.components() {
        match component {
            Component::Prefix(prefix) => {
                use std::path::Prefix;
                let drive = match prefix.kind() {
                    Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
                    _ => {
                        return Err(conflict(
                            "UNC and device paths are not local repository paths",
                        ))
                    }
                };
                // Reject redirectors before CreateFile can contact a network
                // filesystem. The opened handle is checked again afterwards.
                let drive_root = [drive as u16, 58, 92, 0];
                if unsafe { GetDriveTypeW(drive_root.as_ptr()) } != 3 {
                    return Err(conflict("authority requires a fixed local drive"));
                }
                current.push(prefix.as_os_str());
                continue;
            }
            Component::RootDir => current.push(component.as_os_str()),
            Component::Normal(name) => {
                validate_name(name)?;
                current.push(name);
            }
            _ => return Err(invalid("path contains an alias component")),
        }
        let file = open_checked(
            &current,
            READ_ATTRIBUTES | READ_CONTROL,
            SHARE_READ | SHARE_WRITE,
        )?;
        check_handle(&file, true)?;
        held.push(file);
    }
    let directory = held
        .last()
        .ok_or_else(|| invalid("missing absolute directory"))?;
    validate_local_volume(directory)?;
    Ok((final_path(directory)?, held))
}

/// Validated canonical root and a directory handle denying rename/deletion.
/// Operations that traverse below it retain their entire chain in `Parent`.
pub fn open_root(path: &Path) -> io::Result<(PathBuf, File)> {
    let (path, mut held) = absolute_chain(path)?;
    Ok((path, held.pop().ok_or_else(|| invalid("missing root"))?))
}

pub fn lock_gate(path: &Path) -> io::Result<File> {
    super::windows_security::private_file(path, false)
}

pub fn validate_name(name: &OsStr) -> io::Result<()> {
    let name = name
        .to_str()
        .ok_or_else(|| invalid("non-Unicode Windows name"))?;
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with([' ', '.'])
        || name
            .chars()
            .any(|ch| ch < ' ' || "<>:\"/\\|?*".contains(ch))
    {
        return Err(invalid(
            "Windows name is not a single unambiguous component",
        ));
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ((stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(
            stem.get(3..),
            Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        ))
    {
        return Err(invalid("DOS device name is not an authority file"));
    }
    Ok(())
}

/// Retains every ancestor without FILE_SHARE_DELETE. Existing writers/deleters
/// that would defeat these guarantees cause the open to fail closed.
#[derive(Debug)]
pub struct Parent {
    path: PathBuf,
    held: Vec<File>,
}
impl Parent {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn file(&self) -> &File {
        self.held.last().expect("nonempty ancestor chain")
    }
    pub fn identity(&self) -> io::Result<Identity> {
        identity(self.file())
    }
    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            path: self.path.clone(),
            held: self
                .held
                .iter()
                .map(File::try_clone)
                .collect::<io::Result<_>>()?,
        })
    }
    pub fn sync(&self) -> io::Result<()> {
        // This is an actual attempt, not an emulated fsync. Windows may refuse
        // directory flushes; callers must not use it as a publication barrier.
        // Staged files and writable renamed files are flushed independently.
        self.file().sync_all()
    }
    /// Mutation snapshots always include the SACL. Ordinary observations use
    /// read_path and cannot subsequently authorize a rename or deletion.
    pub fn open(&self, name: &str) -> io::Result<Option<Snapshot>> {
        validate_name(OsStr::new(name))?;
        snapshot_at(&self.path.join(name), MAX_FILE_BYTES, true)
    }
    pub fn create(&self, name: &str, bytes: &[u8]) -> io::Result<Snapshot> {
        validate_name(OsStr::new(name))?;
        if bytes.len() > MAX_FILE_BYTES {
            return Err(invalid("staged content exceeds cap"));
        }
        super::windows_security::enable_security_privilege()?;
        let path = self.path.join(name);
        let wide_path = wide(&path)?;
        let security = super::windows_security::PrivateSecurity::new(false)?;
        let attributes = security.attributes();
        let raw = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                GENERIC_READ
                    | GENERIC_WRITE
                    | DELETE
                    | READ_CONTROL
                    | super::windows_security::ACCESS_SYSTEM_SECURITY,
                SHARE_READ,
                &attributes,
                1,
                OPEN_REPARSE_POINT | 0x80000000,
                null_mut(),
            )
        };
        if raw as isize == -1 {
            return Err(io::Error::last_os_error());
        }
        let mut file = unsafe { File::from_raw_handle(raw) };
        check_handle(&file, false)?;
        super::windows_security::verify_private_handle(&file)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        snapshot_from(file, path, MAX_FILE_BYTES, true, true)
    }
}

pub fn hold_parent(path: &Path) -> io::Result<Parent> {
    let absolute = std::path::absolute(path)?;
    if absolute.parent().is_none() && absolute.has_root() {
        let (path, held) = absolute_chain(&absolute)?;
        return Ok(Parent { path, held });
    }
    let name = absolute
        .file_name()
        .ok_or_else(|| invalid("missing final name"))?;
    validate_name(name)?;
    let (path, held) = absolute_chain(absolute.parent().ok_or_else(|| invalid("missing parent"))?)?;
    Ok(Parent { path, held })
}

pub fn open_parent(root: &Path, scope: &str, create: bool) -> io::Result<Parent> {
    if scope.is_empty() || scope.contains('\\') || scope.starts_with('/') {
        return Err(invalid("scope must be a normalized relative path"));
    }
    let names: Vec<&str> = scope.split('/').collect();
    for name in &names {
        validate_name(OsStr::new(name))?;
    }
    let (mut path, mut held) = absolute_chain(root)?;
    for name in &names[..names.len() - 1] {
        path.push(name);
        if create {
            match std::fs::create_dir(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        let next = open_checked(
            &path,
            READ_ATTRIBUTES | READ_CONTROL,
            SHARE_READ | SHARE_WRITE,
        )?;
        check_handle(&next, true)?;
        // Also reject 8.3 aliases and alternate case spellings in transaction
        // scopes; every physical path needs one transport fence spelling.
        let canonical = final_path(&next)?;
        if canonical.file_name() != Some(OsStr::new(name)) {
            return Err(invalid(
                "scope component differs from its canonical Windows spelling",
            ));
        }
        held.push(next);
    }
    Ok(Parent { path, held })
}

#[derive(Debug)]
pub struct Snapshot {
    pub file: File,
    pub path: PathBuf,
    pub identity: Identity,
    pub bytes: Vec<u8>,
    pub hash: String,
    pub attributes: u32,
    pub security_hash: String,
    // Canonical logical security, not self-relative buffer layout. A partial
    // observation never authorizes a namespace mutation.
    security: Vec<u8>,
    full_security: bool,
    basic: BasicInfo,
    // Snapshots retain their source and destination ancestry themselves, even
    // when read_path's temporary parent or a caller's Parent goes out of scope.
    parents: Vec<Parent>,
    writable: bool,
}

fn snapshot_security(file: &File, full: bool) -> io::Result<Vec<u8>> {
    let bytes = if full {
        super::windows_security::full_security_descriptor_bytes(file)?
    } else {
        super::windows_security::security_descriptor_bytes(file)?
    };
    super::windows_security::canonical_security_descriptor(&bytes)
}

fn snapshot_from(
    file: File,
    path: PathBuf,
    max: usize,
    writable: bool,
    full_security: bool,
) -> io::Result<Snapshot> {
    let parents = vec![hold_parent(&path)?];
    check_handle(&file, false)?;
    let before: BasicInfo = info(&file, 0)?;
    let standard: StandardInfo = info(&file, 1)?;
    if standard.length < 0 || standard.length as u64 > max as u64 {
        return Err(invalid("file exceeds read cap"));
    }
    // Mutation images (including staged files and restart recovery) represent
    // only unnamed bytes. Check the pinned handle, not another path resolution.
    // Ordinary read-only observations still expose the unnamed data of any file.
    if full_security {
        require_unnamed_data_only(&file, standard.length)?;
    }
    let id = identity(&file)?;
    let security = snapshot_security(&file, full_security)?;
    let mut reader = &file;
    reader.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::with_capacity(standard.length as usize);
    reader.take(max as u64 + 1).read_to_end(&mut bytes)?;
    let after: BasicInfo = info(&file, 0)?;
    let end: StandardInfo = info(&file, 1)?;
    if bytes.len() > max
        || end.length != bytes.len() as i64
        || end.length != standard.length
        || before.write != after.write
        || before.change != after.change
        || before.attributes != after.attributes
        || identity(&file)? != id
        || snapshot_security(&file, full_security)? != security
    {
        return Err(conflict("file changed during exact bounded read"));
    }
    // Windows sharing modes apply per stream. Recheck rather than relying on
    // the unnamed data handle's share mode to pin the set of streams.
    if full_security {
        require_unnamed_data_only(&file, end.length)?;
    }
    let hash = format!("sha256:{:x}", Sha256::digest(&bytes));
    let security_hash = format!("sha256:{:x}", Sha256::digest(&security));
    Ok(Snapshot {
        file,
        path,
        identity: id,
        bytes,
        hash,
        attributes: after.attributes,
        security_hash,
        security,
        full_security,
        basic: after,
        parents,
        writable,
    })
}

fn snapshot_at(path: &Path, max: usize, mutation: bool) -> io::Result<Option<Snapshot>> {
    let access = if mutation {
        super::windows_security::enable_security_privilege()?;
        GENERIC_READ | DELETE | READ_CONTROL | super::windows_security::ACCESS_SYSTEM_SECURITY
    } else {
        GENERIC_READ | READ_CONTROL
    };
    let file = match open_checked(path, access, SHARE_READ) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) if mutation && matches!(error.raw_os_error(), Some(5 | 1314)) => {
            return Err(super::windows_security::security_unavailable(error));
        }
        Err(error) => return Err(error),
    };
    let actual = final_path(&file)?;
    if actual.file_name() != path.file_name() {
        return Err(invalid("file name is an alternate Windows spelling"));
    }
    snapshot_from(file, path.to_path_buf(), max, false, mutation).map(Some)
}
pub fn read_path(path: &Path, max: usize) -> io::Result<Option<Snapshot>> {
    if max > MAX_FILE_BYTES {
        return Err(invalid("read cap exceeds authority limit"));
    }
    let _parent = hold_parent(path)?;
    snapshot_at(path, max, false)
}

impl Snapshot {
    pub(crate) fn require_mutation_security(&self) -> io::Result<()> {
        if !self.full_security {
            return Err(conflict("security-unavailable: read-only observation lacks full SACL mutation ownership proof"));
        }
        Ok(())
    }

    pub fn revalidate(&self) -> io::Result<()> {
        let current = snapshot_from(
            self.file.try_clone()?,
            self.path.clone(),
            self.bytes.len(),
            self.writable,
            self.full_security,
        )?;
        if current.identity != self.identity
            || current.bytes != self.bytes
            || current.basic.write != self.basic.write
            || current.basic.change != self.basic.change
            || current.attributes != self.attributes
            || current.security != self.security
            || current.full_security != self.full_security
        {
            return Err(conflict(
                "opened file no longer matches the captured exact basis",
            ));
        }
        Ok(())
    }

    /// No replacement flag is ever set. Moving an exact owned old handle to a
    /// backup first, then moving the prepared handle to the vacated name, means
    /// a racing foreign create fails publication without losing its bytes.
    pub fn rename_no_replace(&mut self, parent: &Parent, name: &str) -> io::Result<()> {
        validate_name(OsStr::new(name))?;
        self.require_mutation_security()?;
        let destination = parent.path.join(name);
        let destination_parent = parent.try_clone()?;
        let (storage, byte_len) = rename_information(parent, name)?;
        let mut status = IoStatusBlock {
            status: 0,
            information: 0,
        };
        if self.writable {
            self.file.sync_all()?;
        }
        self.revalidate()?;
        // NT FileRenameInformation supports RootDirectory-relative names.
        // Win32 SetFileInformationByHandle(FileRenameInfo) requires a NULL root
        // and cannot be substituted here. Both ancestor chains remain pinned;
        // the kernel moves this exact revalidated source and refuses clobber.
        let result = unsafe {
            NtSetInformationFile(
                self.file.as_raw_handle(),
                &mut status,
                storage.as_ptr().cast(),
                byte_len,
                FILE_RENAME_INFORMATION,
            )
        };
        if result < 0 {
            return Err(io::Error::from_raw_os_error(
                unsafe { RtlNtStatusToDosError(result) } as i32,
            ));
        }
        self.path = destination;
        self.parents.push(destination_parent);
        // Rename updates ChangeTime; refresh it without weakening byte/ID checks.
        self.basic = info(&self.file, 0)?;
        if self.writable {
            self.file.sync_all()?;
        }
        // Read-only basis handles can rename with DELETE access, but cannot
        // FlushFileBuffers. Persist intent first and recover using the exact ID
        // and retained original if metadata persistence is interrupted.
        Ok(())
    }

    /// Deletes only the opened exact object. If another object occupies a name,
    /// it is untouched; Windows does not resolve the pathname again here.
    pub fn delete(self) -> io::Result<()> {
        self.require_mutation_security()?;
        self.revalidate()?;
        let remove: u8 = 1;
        if unsafe {
            SetFileInformationByHandle(
                self.file.as_raw_handle(),
                4,
                (&remove as *const u8).cast(),
                1,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

// Native FILE_RENAME_INFORMATION, not the public Win32 FILE_RENAME_INFO
// contract: BOOLEAN ReplaceIfExists=false, pinned HANDLE RootDirectory,
// byte-counted single-component UTF-16 FileName with no terminator.
fn rename_information(parent: &Parent, name: &str) -> io::Result<(Vec<usize>, u32)> {
    validate_name(OsStr::new(name))?;
    let encoded: Vec<u16> = OsStr::new(name).encode_wide().collect();
    let root_offset = std::mem::size_of::<usize>();
    let length_offset = root_offset * 2;
    let name_offset = length_offset + 4;
    // The kernel checks sizeof(FILE_RENAME_INFORMATION), including its one
    // WCHAR member and trailing ABI padding, even for a one-unit filename.
    // FileNameLength below still describes only the real UTF-16 name bytes.
    let minimum_size = (name_offset + 2).next_multiple_of(root_offset);
    let byte_len = (name_offset + encoded.len() * 2).max(minimum_size);
    let length =
        u32::try_from(byte_len).map_err(|_| invalid("rename name exceeds native bound"))?;
    let mut storage = vec![0usize; byte_len.div_ceil(std::mem::size_of::<usize>())];
    let out = storage.as_mut_ptr().cast::<u8>();
    unsafe {
        std::ptr::write_unaligned(
            out.add(root_offset).cast::<*mut c_void>(),
            parent.file().as_raw_handle(),
        );
        std::ptr::write_unaligned(
            out.add(length_offset).cast::<u32>(),
            (encoded.len() * 2) as u32,
        );
        std::ptr::copy_nonoverlapping(
            encoded.as_ptr().cast::<u8>(),
            out.add(name_offset),
            encoded.len() * 2,
        );
    }
    Ok((storage, length))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> PathBuf {
        let mut bytes = [0u8; 8];
        super::super::windows_security::random_bytes(&mut bytes).unwrap();
        let path =
            std::env::temp_dir().join(format!("openbuff-fs-{:x}", u64::from_le_bytes(bytes)));
        super::super::windows_security::provision_private_directory(&path).unwrap();
        path
    }
    #[test]
    fn exact_handles_refuse_hardlinks_and_foreign_replacement() {
        let root = fixture();
        let parent = open_parent(&root, "target", false).unwrap();
        let mut staged = parent.create("stage", b"after").unwrap();
        std::fs::write(root.join("target"), b"foreign").unwrap();
        assert_eq!(
            staged
                .rename_no_replace(&parent, "target")
                .unwrap_err()
                .kind(),
            io::ErrorKind::AlreadyExists
        );
        assert_eq!(std::fs::read(root.join("target")).unwrap(), b"foreign");
        assert!(std::fs::rename(&root, root.with_extension("moved")).is_err());
        staged.revalidate().unwrap();
        staged.delete().unwrap();
        drop(parent);
        std::fs::hard_link(root.join("target"), root.join("link")).unwrap();
        assert!(read_path(&root.join("target"), 100).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn native_rename_fields_use_a_relative_pinned_root_and_no_replace() {
        let root = fixture();
        std::fs::create_dir(root.join("destination")).unwrap();
        let source = open_parent(&root, "stage", false).unwrap();
        let destination = open_parent(&root, "destination/renamed-\u{1f9ea}", false).unwrap();
        let name = "renamed-\u{1f9ea}";
        let encoded: Vec<u16> = name.encode_utf16().collect();
        let (storage, length) = rename_information(&destination, name).unwrap();
        let out = storage.as_ptr().cast::<u8>();
        let pointer_size = std::mem::size_of::<usize>();
        assert_eq!(FILE_RENAME_INFORMATION, 10); // NT class, not Win32 class 3.
        unsafe {
            assert_eq!(*out, 0); // ReplaceIfExists=false.
            assert_eq!(
                std::ptr::read_unaligned(out.add(pointer_size).cast::<*mut c_void>()),
                destination.file().as_raw_handle()
            );
            assert_eq!(
                std::ptr::read_unaligned(out.add(pointer_size * 2).cast::<u32>()),
                (encoded.len() * 2) as u32
            );
            assert_eq!(
                std::slice::from_raw_parts(
                    out.add(pointer_size * 2 + 4).cast::<u16>(),
                    encoded.len()
                ),
                encoded
            );
        }
        assert_eq!(length as usize, pointer_size * 2 + 4 + encoded.len() * 2);
        assert!(rename_information(&destination, "../escape").is_err());
        let mut snapshot = source.create("stage", b"exact source").unwrap();
        let id = snapshot.identity.clone();
        snapshot.rename_no_replace(&destination, name).unwrap();
        assert_eq!(identity(&snapshot.file).unwrap(), id);
        assert_eq!(
            final_path(&snapshot.file).unwrap(),
            destination.path().join(name)
        );
        snapshot.revalidate().unwrap();
        snapshot.delete().unwrap();
        drop(source);
        drop(destination);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn one_unit_names_keep_the_native_structure_minimum_and_restore_exact_ids() {
        let root = fixture();
        std::fs::write(root.join("a"), b"original").unwrap();
        let parent = open_parent(&root, "a", false).unwrap();
        let (storage, length) = rename_information(&parent, "a").unwrap();
        let width = std::mem::size_of::<usize>();
        assert_eq!(length as usize, (width * 2 + 6).next_multiple_of(width));
        unsafe {
            assert_eq!(
                std::ptr::read_unaligned(
                    storage.as_ptr().cast::<u8>().add(width * 2).cast::<u32>()
                ),
                2
            );
        }
        let mut original = parent.open("a").unwrap().unwrap();
        let id = original.identity.clone();
        original.rename_no_replace(&parent, "before").unwrap();
        original.rename_no_replace(&parent, "a").unwrap();
        original.revalidate().unwrap();
        assert_eq!(original.identity, id);
        assert_eq!(std::fs::read(root.join("a")).unwrap(), b"original");
        let mut staged = parent.create("staged", b"replacement").unwrap();
        assert_eq!(
            staged.rename_no_replace(&parent, "a").unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        original.rename_no_replace(&parent, "before").unwrap();
        staged.rename_no_replace(&parent, "a").unwrap();
        staged.delete().unwrap();
        original.rename_no_replace(&parent, "a").unwrap();
        original.revalidate().unwrap();
        drop(original);
        drop(parent);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn rename_publishes_exact_id_and_can_restore_original_without_overwrite() {
        let root = fixture();
        std::fs::write(root.join("target"), b"before").unwrap();
        let parent = open_parent(&root, "target", false).unwrap();
        let mut original = parent.open("target").unwrap().unwrap();
        let original_id = original.identity.clone();
        let mut after = parent.create("after", b"after").unwrap();
        let after_id = after.identity.clone();
        original.rename_no_replace(&parent, "backup").unwrap();
        after.rename_no_replace(&parent, "target").unwrap();
        after.delete().unwrap();
        original.rename_no_replace(&parent, "target").unwrap();
        assert_eq!(original.identity, original_id);
        assert_ne!(original.identity, after_id);
        assert_eq!(original.bytes, b"before");
        original.revalidate().unwrap();
        drop(original);
        drop(parent);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn held_exact_basis_excludes_foreign_writes() {
        let root = fixture();
        std::fs::write(root.join("target"), b"basis").unwrap();
        let snapshot = read_path(&root.join("target"), 100).unwrap().unwrap();
        assert!(std::fs::write(root.join("target"), b"foreign").is_err());
        assert!(std::fs::remove_file(root.join("target")).is_err());
        snapshot.revalidate().unwrap();
        drop(snapshot);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn symlink_ancestor_is_refused_when_privilege_available() {
        let root = fixture();
        std::fs::create_dir(root.join("real")).unwrap();
        if std::os::windows::fs::symlink_dir(root.join("real"), root.join("alias")).is_ok() {
            assert!(open_parent(&root, "alias/file", false).is_err());
            std::fs::remove_dir(root.join("alias")).unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn names_refuse_ads_devices_and_aliases() {
        for name in ["x:y", "a.", "a ", "NUL", "com1.txt", "..", "a\\b"] {
            assert!(validate_name(OsStr::new(name)).is_err());
        }
    }
}
