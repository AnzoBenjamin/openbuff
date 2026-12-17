//! Windows user-private local named-pipe daemon for `openbuff-intelligence`.
//!
//! Uses `CreateNamedPipeW` with `PIPE_REJECT_REMOTE_CLIENTS`, an owner-only
//! SDDL DACL (`D:P(A;;GA;;;OW)`), a lifetime sentinel connection on the first
//! instance (preventing name-squatting gaps), and `ImpersonateNamedPipeClient`
//! + `EqualSid` same-user verification on every accepted client before
//! dispatching any IPC request.

use crate::{open, serve_connection_with_root};
use openbuff_intelligence_core::query::IntelligenceEngine;
use openbuff_intelligence_core::runtime::IntelligenceRuntime;
use openbuff_intelligence_core::windows_intelligence_pipe_name;
use std::ffi::c_void;
use std::fs::File;
use std::io::{self, BufReader};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::PathBuf;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const PIPE_TYPE_BYTE_REJECT_REMOTE: u32 = 0x0000_0008;
const PIPE_UNLIMITED_INSTANCES: u32 = 255;
const ERROR_PIPE_CONNECTED: i32 = 535;
const SDDL_REVISION_1: u32 = 1;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_USER_CLASS: u32 = 1;
const INVALID_HANDLE_VALUE: isize = -1;

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut c_void,
    inherit: i32,
}

#[repr(C)]
struct SidAndAttributes {
    sid: *mut c_void,
    attributes: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        open_mode: u32,
        pipe_mode: u32,
        instances: u32,
        output_size: u32,
        input_size: u32,
        timeout: u32,
        attributes: *const SecurityAttributes,
    ) -> *mut c_void;
    fn ConnectNamedPipe(pipe: *mut c_void, overlapped: *mut c_void) -> i32;
    fn DisconnectNamedPipe(pipe: *mut c_void) -> i32;
    fn CloseHandle(handle: *mut c_void) -> i32;
    fn LocalFree(mem: *mut c_void) -> *mut c_void;
    fn GetCurrentProcess() -> *mut c_void;
    fn GetCurrentThread() -> *mut c_void;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        sddl: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;
    fn ImpersonateNamedPipeClient(pipe: *mut c_void) -> i32;
    fn RevertToSelf() -> i32;
    fn OpenProcessToken(process: *mut c_void, access: u32, token: *mut *mut c_void) -> i32;
    fn OpenThreadToken(
        thread: *mut c_void,
        access: u32,
        open_as_self: i32,
        token: *mut *mut c_void,
    ) -> i32;
    fn GetTokenInformation(
        token: *mut c_void,
        class: u32,
        info: *mut c_void,
        len: u32,
        return_len: *mut u32,
    ) -> i32;
    fn GetLengthSid(sid: *mut c_void) -> u32;
    fn EqualSid(sid1: *mut c_void, sid2: *mut c_void) -> i32;
}

fn wide_str(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

struct OwnerOnlySecurity {
    descriptor: *mut c_void,
}

impl OwnerOnlySecurity {
    fn new() -> io::Result<Self> {
        let sddl = wide_str("D:P(A;;GA;;;OW)");
        let mut descriptor = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { descriptor })
    }

    fn attributes(&self) -> SecurityAttributes {
        SecurityAttributes {
            length: std::mem::size_of::<SecurityAttributes>() as u32,
            descriptor: self.descriptor,
            inherit: 0,
        }
    }
}

impl Drop for OwnerOnlySecurity {
    fn drop(&mut self) {
        if !self.descriptor.is_null() {
            unsafe {
                LocalFree(self.descriptor);
            }
        }
    }
}

fn token_sid(token: *mut c_void) -> io::Result<Vec<u8>> {
    let mut needed = 0u32;
    unsafe {
        GetTokenInformation(token, TOKEN_USER_CLASS, null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buf = vec![0u8; needed as usize];
    if unsafe {
        GetTokenInformation(
            token,
            TOKEN_USER_CLASS,
            buf.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let user = unsafe { &*(buf.as_ptr() as *const SidAndAttributes) };
    let sid_len = unsafe { GetLengthSid(user.sid) } as usize;
    if sid_len == 0 {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "Empty SID"));
    }
    Ok(unsafe { std::slice::from_raw_parts(user.sid.cast::<u8>(), sid_len) }.to_vec())
}

fn current_process_sid() -> io::Result<Vec<u8>> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let res = token_sid(token);
    unsafe {
        CloseHandle(token);
    }
    res
}

fn authenticate_pipe_client(pipe: &File, expected_sid: &[u8]) -> io::Result<()> {
    if unsafe { ImpersonateNamedPipeClient(pipe.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut token = null_mut();
    let result = if unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token) } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        let sid_res = token_sid(token);
        unsafe {
            CloseHandle(token);
        }
        sid_res.and_then(|actual| {
            if unsafe {
                EqualSid(
                    actual.as_ptr() as *mut c_void,
                    expected_sid.as_ptr() as *mut c_void,
                )
            } != 0
            {
                Ok(())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "Named pipe client is a different user",
                ))
            }
        })
    };
    if unsafe { RevertToSelf() } == 0 {
        std::process::abort();
    }
    result
}

fn create_pipe_instance(pipe_name: &str, first: bool) -> io::Result<File> {
    let wide = wide_str(pipe_name);
    let security = OwnerOnlySecurity::new()?;
    let attrs = security.attributes();
    let open_mode = PIPE_ACCESS_DUPLEX | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
    let raw = unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            open_mode,
            PIPE_TYPE_BYTE_REJECT_REMOTE,
            PIPE_UNLIMITED_INSTANCES,
            64 * 1024,
            64 * 1024,
            0,
            &attrs,
        )
    };
    if raw as isize == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(raw) })
}

fn connect_pipe(file: &File) -> io::Result<()> {
    if unsafe { ConnectNamedPipe(file.as_raw_handle(), null_mut()) } != 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(ERROR_PIPE_CONNECTED) {
        Ok(())
    } else {
        Err(err)
    }
}

struct DisconnectGuard(File);
impl Drop for DisconnectGuard {
    fn drop(&mut self) {
        unsafe {
            DisconnectNamedPipe(self.0.as_raw_handle());
        }
    }
}

struct ActiveConnGuard {
    active: Arc<AtomicUsize>,
    last: Arc<Mutex<Instant>>,
}

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
        if let Ok(mut t) = self.last.lock() {
            *t = Instant::now();
        }
    }
}

pub fn daemon(directory: PathBuf) -> Result<(), String> {
    let db = Arc::new(Mutex::new(open(&directory)?));
    let v2_engine = IntelligenceRuntime::new(IntelligenceEngine::open(&directory)?)?;
    let daemon_bound_root: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let expected_sid = Arc::new(current_process_sid().map_err(|e| e.to_string())?);
    let pipe_name = windows_intelligence_pipe_name(&directory);

    let first = match create_pipe_instance(&pipe_name, true) {
        Ok(f) => f,
        Err(e) => {
            // Another live daemon already holds the first instance.
            if std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&pipe_name)
                .is_ok()
            {
                return Ok(());
            }
            return Err(e.to_string());
        }
    };
    let sentinel = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&pipe_name)
        .map_err(|e| e.to_string())?;
    connect_pipe(&first).map_err(|e| e.to_string())?;
    let _lifetime_first = (first, sentinel);

    let _ = std::fs::write(directory.join("service.pipe"), format!("{pipe_name}\n"));
    let mut pending = create_pipe_instance(&pipe_name, false).map_err(|e| e.to_string())?;

    let active = Arc::new(AtomicUsize::new(0));
    let last = Arc::new(Mutex::new(Instant::now()));
    let shutdown_requested = Arc::new(AtomicBool::new(false));

    // Background idle/shutdown monitor unblocks ConnectNamedPipe by opening a
    // local wakeup handle once idle timeout or explicit shutdown is reached.
    {
        let active = active.clone();
        let last = last.clone();
        let shutdown_requested = shutdown_requested.clone();
        let wake_pipe = pipe_name.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(1));
            let idle = active.load(Ordering::SeqCst) == 0
                && (shutdown_requested.load(Ordering::SeqCst)
                    || last
                        .lock()
                        .map(|t| t.elapsed() > Duration::from_secs(900))
                        .unwrap_or(false));
            if idle {
                shutdown_requested.store(true, Ordering::SeqCst);
                let _ = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&wake_pipe);
                break;
            }
        });
    }

    loop {
        if connect_pipe(&pending).is_err() {
            unsafe {
                DisconnectNamedPipe(pending.as_raw_handle());
            }
            if shutdown_requested.load(Ordering::SeqCst) {
                break;
            }
            continue;
        }
        if shutdown_requested.load(Ordering::SeqCst) && active.load(Ordering::SeqCst) == 0 {
            unsafe {
                DisconnectNamedPipe(pending.as_raw_handle());
            }
            break;
        }
        let next = create_pipe_instance(&pipe_name, false).map_err(|e| e.to_string())?;
        let current = std::mem::replace(&mut pending, next);

        if active.load(Ordering::SeqCst) >= 32 {
            let _drop_now = DisconnectGuard(current);
            continue;
        }
        active.fetch_add(1, Ordering::SeqCst);
        let db = db.clone();
        let v2_engine = v2_engine.clone();
        let daemon_bound_root = daemon_bound_root.clone();
        let expected_sid = expected_sid.clone();
        let guard = ActiveConnGuard {
            active: active.clone(),
            last: last.clone(),
        };
        let shutdown_requested = shutdown_requested.clone();
        std::thread::spawn(move || {
            let _guard = guard;
            let disconnect = DisconnectGuard(current);
            if authenticate_pipe_client(&disconnect.0, &expected_sid).is_err() {
                return;
            }
            let Ok(reader_file) = disconnect.0.try_clone() else {
                return;
            };
            let Ok(mut writer_file) = disconnect.0.try_clone() else {
                return;
            };
            serve_connection_with_root(
                &mut BufReader::new(reader_file),
                &mut writer_file,
                &db,
                Some(v2_engine.clone()),
                daemon_bound_root,
            );
            if v2_engine.shutdown_requested() {
                shutdown_requested.store(true, Ordering::SeqCst);
            }
        });
    }

    let _ = std::fs::remove_file(directory.join("service.pipe"));
    Ok(())
}
