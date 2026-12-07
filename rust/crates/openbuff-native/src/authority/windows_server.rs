//! User-only local byte-mode pipes. The first instance stays connected to a
//! private sentinel client for the daemon lifetime. A new listening instance is
//! created before dispatching each accepted client, so no name-squatting gap
//! exists even when every dispatched client disconnects simultaneously.
use super::super::{windows_fs, windows_security};
use super::*;
use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr::null_mut;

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
        attributes: *const windows_security::SecurityAttributes,
    ) -> *mut c_void;
    fn ConnectNamedPipe(pipe: *mut c_void, overlapped: *mut c_void) -> i32;
    fn DisconnectNamedPipe(pipe: *mut c_void) -> i32;
    fn ReadFile(
        file: *mut c_void,
        buffer: *mut c_void,
        size: u32,
        read: *mut u32,
        overlapped: *mut c_void,
    ) -> i32;
    fn SetNamedPipeHandleState(
        pipe: *mut c_void,
        mode: *const u32,
        count: *const u32,
        timeout: *const u32,
    ) -> i32;
}

fn challenge_mode(file: &File, enabled: bool) -> io::Result<()> {
    // PIPE_NOWAIT makes synchronous ReadFile/WriteFile return immediately.
    // The deadline wrapper polls only during the challenge, then restores WAIT.
    let mode: u32 = if enabled { 1 } else { 0 };
    if unsafe {
        SetNamedPipeHandleState(
            file.as_raw_handle(),
            &mode,
            std::ptr::null(),
            std::ptr::null(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

struct DeadlinePipe {
    file: File,
    deadline: ChallengeDeadline,
}
impl DeadlinePipe {
    fn pause(&self) -> io::Result<()> {
        let remaining = self.deadline.remaining()?.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::WouldBlock,
                "pipe is not in a publication challenge",
            )
        })?;
        std::thread::sleep(remaining.min(Duration::from_millis(10)));
        Ok(())
    }
}
impl Read for DeadlinePipe {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        loop {
            if self.deadline.remaining()?.is_none() {
                return self.file.read(bytes);
            }
            if bytes.is_empty() {
                return Ok(0);
            }
            // std::fs::File maps ERROR_NO_DATA to EOF. During PIPE_NOWAIT
            // that error means an idle connected peer, so retain the raw error.
            let mut read = 0;
            let result = unsafe {
                ReadFile(
                    self.file.as_raw_handle(),
                    bytes.as_mut_ptr().cast(),
                    bytes.len().min(u32::MAX as usize) as u32,
                    &mut read,
                    null_mut(),
                )
            };
            if result != 0 {
                return Ok(read as usize);
            }
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(232) {
                // In particular, ERROR_BROKEN_PIPE (109) is a disconnect.
                return Err(error);
            }
            self.pause()?;
        }
    }
}
impl Write for DeadlinePipe {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        loop {
            let challenged = self.deadline.remaining()?.is_some();
            match self.file.write(bytes) {
                Ok(0) if challenged && !bytes.is_empty() => self.pause()?,
                Err(error) if challenged && error.raw_os_error() == Some(232) => self.pause()?,
                result => return result,
            }
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        // File is unbuffered. Never FlushFileBuffers on the server pipe: that
        // waits for the peer to consume bytes and ignores our read deadline.
        Ok(())
    }
}

fn create(path: &Path, first: bool) -> io::Result<File> {
    validate_pipe_name(path)
        .map_err(|message| io::Error::new(io::ErrorKind::InvalidInput, message))?;
    let name = windows_fs::wide(path)?;
    let security = windows_security::PrivateSecurity::new(false)?;
    let attributes = security.attributes();
    // PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE; synchronous byte
    // stream with PIPE_REJECT_REMOTE_CLIENTS. No TCP transport exists here.
    let mode = 3 | if first { 0x00080000 } else { 0 };
    let raw = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            mode,
            0x8,
            255,
            64 * 1024,
            64 * 1024,
            0,
            &attributes,
        )
    };
    if raw as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(raw) };
    windows_security::verify_private_handle(&file)?;
    Ok(file)
}
fn connect(file: &File) -> io::Result<()> {
    if unsafe { ConnectNamedPipe(file.as_raw_handle(), null_mut()) } != 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    // A client may connect between creation and ConnectNamedPipe.
    if error.raw_os_error() == Some(535) {
        Ok(())
    } else {
        Err(error)
    }
}

struct Disconnect(File);
impl Drop for Disconnect {
    fn drop(&mut self) {
        unsafe {
            DisconnectNamedPipe(self.0.as_raw_handle());
        }
    }
}

pub(super) fn run(parsed: DaemonArgs, authority: Authority) -> i32 {
    let first = match create(&parsed.socket, true) {
        Ok(file) => file,
        Err(error) => return bind_failed(error),
    };
    // Reserve the first instance with our own local client. Keeping merely a
    // disconnected duplicate can leave a connectable but unserved instance;
    // the sentinel keeps this lifetime gate busy and outside client selection.
    // A same-user connection winning this tiny startup race causes a closed
    // startup failure rather than a server whose gate belongs to that client.
    let sentinel = match std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&parsed.socket)
    {
        Ok(file) => file,
        Err(error) => return bind_failed(error),
    };
    if let Err(error) = connect(&first) {
        return bind_failed(error);
    }
    let _lifetime_first_instance = (first, sentinel);
    let mut pending = match create(&parsed.socket, false) {
        Ok(file) => file,
        Err(error) => return bind_failed(error),
    };
    ready(&parsed, &authority);
    let shared = Arc::new(Mutex::new(authority));
    loop {
        if connect(&pending).is_err() {
            unsafe {
                DisconnectNamedPipe(pending.as_raw_handle());
            }
            continue;
        }
        // Establish the next protected listening instance BEFORE passing the
        // current handle to a worker, and fail closed if continuity is lost.
        let next = match create(&parsed.socket, false) {
            Ok(file) => file,
            Err(error) => return bind_failed(error),
        };
        let current = std::mem::replace(&mut pending, next);
        let shared = Arc::clone(&shared);
        std::thread::spawn(move || {
            let disconnect = Disconnect(current);
            let Ok(reader) = disconnect.0.try_clone() else {
                return;
            };
            let Ok(writer) = disconnect.0.try_clone() else {
                return;
            };
            let deadline = ChallengeDeadline::default();
            serve(
                DeadlinePipe {
                    file: reader,
                    deadline: deadline.clone(),
                },
                DeadlinePipe {
                    file: writer,
                    deadline: deadline.clone(),
                },
                shared,
                || windows_security::authenticate_pipe_client(&disconnect.0),
                deadline,
                |enabled| challenge_mode(&disconnect.0, enabled),
            );
            // Disconnect cancels an idle/broken peer; never FlushFileBuffers
            // on a server pipe, which can block forever on a client not reading.
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn connected_client_authenticates_and_disconnects_without_a_flush_wait() {
        let mut random = [0u8; 8];
        windows_security::random_bytes(&mut random).unwrap();
        let name = PathBuf::from(format!(
            r"\\.\pipe\openbuff-authority-session-{:x}",
            u64::from_le_bytes(random)
        ));
        let server = Disconnect(create(&name, true).unwrap());
        let worker = std::thread::spawn(move || {
            let mut client = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(name)
                .unwrap();
            client
                .write_all(b"{\"op\":\"hello\",\"protocol\":1}\n")
                .unwrap();
            let mut reply = [0u8; 3];
            client.read_exact(&mut reply).unwrap();
            assert_eq!(&reply, b"ok\n");
        });
        connect(&server.0).unwrap();
        let mut reader = BufReader::new(server.0.try_clone().unwrap());
        let line = read_line(&mut reader).unwrap().unwrap().unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&line).unwrap()["op"],
            "hello"
        );
        windows_security::authenticate_pipe_client(&server.0).unwrap();
        (&server.0).write_all(b"ok\n").unwrap();
        worker.join().unwrap();
        // ReadFile may report broken pipe or zero-byte EOF, both close a session.
        assert!(matches!(read_line(&mut reader), Ok(None) | Err(_)));
    }
    #[test]
    fn publication_challenge_deadline_bounds_idle_reads_and_backpressured_writes() {
        for test_write in [false, true] {
            let mut random = [0u8; 8];
            windows_security::random_bytes(&mut random).unwrap();
            let name = PathBuf::from(format!(
                r"\\.\pipe\openbuff-authority-deadline-{:x}",
                u64::from_le_bytes(random)
            ));
            let server = Disconnect(create(&name, true).unwrap());
            let (release, wait) = std::sync::mpsc::channel();
            let worker = std::thread::spawn(move || {
                let mut client = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(name)
                    .unwrap();
                client.write_all(b"hello\n").unwrap();
                // Keep the pipe open without reading or writing challenge data.
                let _ = wait.recv_timeout(Duration::from_secs(5));
            });
            connect(&server.0).unwrap();
            let mut greeting = [0u8; 6];
            (&server.0).read_exact(&mut greeting).unwrap();
            assert_eq!(&greeting, b"hello\n");
            let deadline = ChallengeDeadline::default();
            let started = Instant::now();
            *deadline.0.lock().unwrap() = Some(Instant::now() + Duration::from_millis(100));
            challenge_mode(&server.0, true).unwrap();
            let mut io = DeadlinePipe {
                file: server.0.try_clone().unwrap(),
                deadline,
            };
            let result = if test_write {
                // More than the pipe buffer; the peer deliberately never drains.
                io.write_all(&vec![b'x'; 1024 * 1024])
            } else {
                io.read_exact(&mut [0u8; 1])
            };
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
            assert!(started.elapsed() >= Duration::from_millis(100));
            assert!(started.elapsed() < Duration::from_secs(2));
            challenge_mode(&server.0, false).unwrap();
            release.send(()).unwrap();
            worker.join().unwrap();
        }
    }

    #[test]
    fn first_instance_owns_name_until_last_server_handle_closes() {
        let mut random = [0u8; 8];
        windows_security::random_bytes(&mut random).unwrap();
        let name = PathBuf::from(format!(
            r"\\.\pipe\openbuff-authority-test-{:x}",
            u64::from_le_bytes(random)
        ));
        let first = create(&name, true).unwrap();
        let retained = first.try_clone().unwrap();
        let next = create(&name, false).unwrap();
        assert!(create(&name, true).is_err());
        drop(first);
        drop(next);
        assert!(create(&name, true).is_err());
        drop(retained);
        assert!(create(&name, true).is_ok());
    }
}
