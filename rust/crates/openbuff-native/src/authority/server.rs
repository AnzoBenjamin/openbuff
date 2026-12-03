//! Daemon transport for the repository authority: newline-delimited JSON over
//! a private Unix socket. One thread per client, one shared `Authority`.
//!
//! The daemon owns the OS gate for its whole life. If it dies, clients get a
//! connection error; nothing in this crate falls back to another backend.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::{system_clock, Authority, Refusal, Session, MAX_CONTENT_BYTES};

/// Largest accepted request line: hex content doubles the byte count.
const MAX_LINE_BYTES: usize = MAX_CONTENT_BYTES * 2 + 64 * 1024;

pub struct DaemonArgs {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub socket: PathBuf,
}

pub fn parse_args(args: &[String]) -> Result<DaemonArgs, String> {
    let mut root = None;
    let mut state_dir = None;
    let mut socket = None;
    let mut iter = args.iter();
    while let Some(flag) = iter.next() {
        let value = iter.next().ok_or_else(|| format!("`{flag}` needs a value"))?;
        match flag.as_str() {
            "--root" => root = Some(PathBuf::from(value)),
            "--state-dir" => state_dir = Some(PathBuf::from(value)),
            "--socket" => socket = Some(PathBuf::from(value)),
            other => return Err(format!("unknown argument `{other}`")),
        }
    }
    let state_dir = state_dir.ok_or("`--state-dir` is required")?;
    Ok(DaemonArgs {
        root: root.ok_or("`--root` is required")?,
        socket: socket.unwrap_or_else(|| state_dir.join("authority.sock")),
        state_dir,
    })
}

/// Read one request line, enforcing the size cap. `Ok(None)` is a clean EOF.
fn read_line<R: BufRead>(reader: &mut R) -> std::io::Result<Option<Result<Vec<u8>, ()>>> {
    let mut line = Vec::new();
    let read = reader.by_ref().take(MAX_LINE_BYTES as u64 + 1).read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.last() != Some(&b'\n') && line.len() > MAX_LINE_BYTES {
        return Ok(Some(Err(())));
    }
    Ok(Some(Ok(line)))
}

fn serve(stream: UnixStream, authority: Arc<Mutex<Authority>>) {
    let Ok(read_half) = stream.try_clone() else { return };
    let mut reader = BufReader::new(read_half);
    let mut writer = stream;
    let mut session = Session::default();
    loop {
        let response = match read_line(&mut reader) {
            Ok(None) | Err(_) => return,
            Ok(Some(Err(()))) => {
                let refusal = Refusal::new("request-too-large", "request line exceeds the size cap");
                let _ = writeln!(writer, "{}", refusal.to_json());
                return;
            }
            Ok(Some(Ok(bytes))) => match serde_json::from_slice::<Value>(&bytes) {
                Err(error) => Refusal::new("bad-json", error.to_string()).to_json(),
                Ok(request) => {
                    let mut guard = authority.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.handle(&mut session, &request)
                }
            },
        };
        if writeln!(writer, "{response}").is_err() || writer.flush().is_err() {
            return;
        }
    }
}

/// Run the daemon until killed. Returns a process exit code on startup failure.
pub fn run(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(parsed) => parsed,
        Err(message) => {
            println!("{}", json!({"ok": false, "role": "daemon", "error": "bad-arguments", "message": message}));
            return 2;
        }
    };
    let authority = match Authority::open(&parsed.root, &parsed.state_dir, system_clock()) {
        Ok(authority) => authority,
        Err(refusal) => {
            let mut line = refusal.to_json();
            if let Some(map) = line.as_object_mut() {
                map.insert("role".into(), json!("daemon"));
            }
            println!("{line}");
            return 3;
        }
    };
    // A different repository can be configured with the same custom path.
    // Only reclaim an abandoned socket and preserve existing non-socket files.
    if let Err(error) = remove_abandoned_socket(&parsed.socket) {
        println!("{}", json!({"ok": false, "role": "daemon", "error": "bind-failed", "message": error.to_string()}));
        return 3;
    }
    let listener = match UnixListener::bind(&parsed.socket) {
        Ok(listener) => listener,
        Err(error) => {
            println!("{}", json!({"ok": false, "role": "daemon", "error": "bind-failed", "message": error.to_string()}));
            return 3;
        }
    };
    let _ = std::fs::set_permissions(&parsed.socket, std::fs::Permissions::from_mode(0o600));
    let record = authority.record().ok();
    println!(
        "{}",
        json!({
            "ok": true,
            "role": "daemon",
            "ready": true,
            "pid": std::process::id(),
            "socket": parsed.socket,
            "epoch": record.as_ref().map(|r| r.epoch),
            "phase": record.as_ref().map(|r| r.phase.clone()),
        })
    );
    let _ = std::io::stdout().flush();
    let shared = Arc::new(Mutex::new(authority));
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let shared = Arc::clone(&shared);
                std::thread::spawn(move || serve(stream, shared));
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
        Ok(_) => return Err(Error::new(ErrorKind::AlreadyExists, "socket path is occupied by a non-socket file")),
    }
    match UnixStream::connect(path) {
        Ok(_) => Err(Error::new(ErrorKind::AddrInUse, "socket is already accepting connections")),
        Err(error) if error.kind() == ErrorKind::ConnectionRefused => std::fs::remove_file(path),
        Err(error) => Err(error),
    }
}
