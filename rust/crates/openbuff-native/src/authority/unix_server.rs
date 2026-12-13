//! Unix transport, retaining the private socket and abandoned-socket policy.
use super::*;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
#[path = "unix_publication_check_tests.rs"]
mod publication_check_tests;

struct DeadlineStream {
    stream: UnixStream,
    deadline: ChallengeDeadline,
}
impl Read for DeadlineStream {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        self.stream.set_read_timeout(self.deadline.remaining()?)?;
        self.stream.read(bytes)
    }
}
impl Write for DeadlineStream {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.stream.set_write_timeout(self.deadline.remaining()?)?;
        self.stream.write(bytes)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

fn serve_stream(stream: UnixStream, authority: Arc<Mutex<Authority>>) {
    if openbuff_intelligence_core::verify_unix_peer_uid(&stream).is_err() {
        return;
    }
    if let Ok(reader) = stream.try_clone() {
        let deadline = ChallengeDeadline::default();
        serve(
            DeadlineStream {
                stream: reader,
                deadline: deadline.clone(),
            },
            DeadlineStream {
                stream,
                deadline: deadline.clone(),
            },
            authority,
            || Ok(()),
            deadline,
            |_| Ok(()),
        );
    }
}

pub(super) fn run(parsed: DaemonArgs, authority: Authority) -> i32 {
    if let Some(parent) = parsed.socket.parent().filter(|p| !p.as_os_str().is_empty()) {
        if !parent.exists() {
            if let Err(error) = std::fs::create_dir_all(parent) {
                return bind_failed(error);
            }
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    if let Err(error) = remove_abandoned_socket(&parsed.socket) {
        return bind_failed(error);
    }
    let listener = match UnixListener::bind(&parsed.socket) {
        Ok(listener) => listener,
        Err(error) => return bind_failed(error),
    };
    let _ = std::fs::set_permissions(&parsed.socket, std::fs::Permissions::from_mode(0o600));
    ready(&parsed, &authority);
    let shared = Arc::new(Mutex::new(authority));
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let shared = Arc::clone(&shared);
                std::thread::spawn(move || {
                    serve_stream(stream, shared);
                });
            }
            Err(_) => continue,
        }
    }
    0
}

fn remove_abandoned_socket(path: &std::path::Path) -> std::io::Result<()> {
    use std::io::{Error, ErrorKind};
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
        Ok(info) if info.file_type().is_socket() => {}
        Ok(_) => {
            return Err(Error::new(
                ErrorKind::AlreadyExists,
                "socket path is occupied by a non-socket file",
            ))
        }
    }
    match UnixStream::connect(path) {
        Ok(_) => Err(Error::new(
            ErrorKind::AddrInUse,
            "socket is already accepting connections",
        )),
        Err(error) if error.kind() == ErrorKind::ConnectionRefused => std::fs::remove_file(path),
        Err(error) => Err(error),
    }
}
