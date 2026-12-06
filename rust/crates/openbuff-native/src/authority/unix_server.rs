//! Unix transport, retaining the private socket and abandoned-socket policy.
use super::*;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};

pub(super) fn run(parsed: DaemonArgs, authority: Authority) -> i32 {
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
                    if let Ok(reader) = stream.try_clone() {
                        serve(reader, stream, shared, || Ok(()));
                    }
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
