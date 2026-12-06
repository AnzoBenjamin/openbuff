//! Newline JSON transport shared by private Unix sockets and local Windows
//! named pipes. Both use the same per-connection hello/session protocol.
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(any(windows, test))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use super::{system_clock, Authority, Refusal, Session, MAX_CONTENT_BYTES};
use serde_json::{json, Value};

#[cfg(unix)]
#[path = "unix_server.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows_server.rs"]
mod platform;

const MAX_LINE_BYTES: usize = MAX_CONTENT_BYTES * 2 + 64 * 1024;
pub struct DaemonArgs {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub socket: PathBuf,
}

/// SDK and daemon deliberately accept exactly one local named-pipe namespace.
/// UNC hosts, NT device aliases, slash variants and nested pipe names are refused.
#[cfg(any(windows, test))]
fn validate_pipe_name(path: &Path) -> Result<(), String> {
    let name = path.to_str().ok_or("pipe endpoint must be Unicode")?;
    let suffix = name
        .strip_prefix(r"\\.\pipe\openbuff-authority-")
        .ok_or("endpoint must use \\\\.\\pipe\\openbuff-authority-<name>")?;
    if suffix.is_empty()
        || suffix.len() > 128
        || !suffix
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err("pipe name requires 1..128 ASCII letters, digits, underscore or hyphen".into());
    }
    Ok(())
}

#[cfg(windows)]
fn default_endpoint(root: &Path, state: &Path) -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for path in [root, state] {
        let canonical = std::fs::canonicalize(path).map_err(|error| error.to_string())?;
        let text = canonical
            .to_str()
            .ok_or("endpoint namespace is not Unicode")?;
        let text = text.strip_prefix(r"\\?\").unwrap_or(text);
        hash.update((text.len() as u64).to_le_bytes());
        hash.update(text.as_bytes());
    }
    Ok(PathBuf::from(format!(
        r"\\.\pipe\openbuff-authority-{:x}",
        hash.finalize()
    )))
}

pub fn parse_args(args: &[String]) -> Result<DaemonArgs, String> {
    let mut root = None;
    let mut state_dir = None;
    let mut socket = None;
    let mut iter = args.iter();
    while let Some(flag) = iter.next() {
        let value = iter
            .next()
            .ok_or_else(|| format!("`{flag}` needs a value"))?;
        match flag.as_str() {
            "--root" => root = Some(PathBuf::from(value)),
            "--state-dir" => state_dir = Some(PathBuf::from(value)),
            "--socket" => socket = Some(PathBuf::from(value)),
            other => return Err(format!("unknown argument `{other}`")),
        }
    }
    let root = root.ok_or("`--root` is required")?;
    let state_dir = state_dir.ok_or("`--state-dir` is required")?;
    #[cfg(unix)]
    let socket = socket.unwrap_or_else(|| state_dir.join("authority.sock"));
    #[cfg(windows)]
    let socket = match socket {
        Some(socket) => {
            validate_pipe_name(&socket)?;
            socket
        }
        // State is provisioned by Authority::open, so defer deriving the default
        // until after that operation if it does not yet exist.
        None => PathBuf::new(),
    };
    Ok(DaemonArgs {
        root,
        socket,
        state_dir,
    })
}

fn read_line<R: BufRead>(reader: &mut R) -> std::io::Result<Option<Result<Vec<u8>, ()>>> {
    let mut line = Vec::new();
    let read = reader
        .by_ref()
        .take(MAX_LINE_BYTES as u64 + 1)
        .read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.len() > MAX_LINE_BYTES {
        return Ok(Some(Err(())));
    }
    if line.last() != Some(&b'\n') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "unterminated request",
        ));
    }
    Ok(Some(Ok(line)))
}

fn serve<R: Read, W: Write, A: FnOnce() -> std::io::Result<()>>(
    read_half: R,
    mut writer: W,
    authority: Arc<Mutex<Authority>>,
    authenticate: A,
) {
    let mut reader = BufReader::new(read_half);
    let mut session = Session::default();
    let mut authenticate = Some(authenticate);
    loop {
        let bytes = match read_line(&mut reader) {
            Ok(None) | Err(_) => return,
            Ok(Some(Err(()))) => {
                let refusal =
                    Refusal::new("request-too-large", "request line exceeds the size cap");
                let _ = writeln!(writer, "{}", refusal.to_json());
                return;
            }
            Ok(Some(Ok(bytes))) => bytes,
        };
        // Impersonation authenticates the security context of data actually
        // read from a Windows pipe. No request reaches Authority before this.
        if let Some(check) = authenticate.take() {
            if check().is_err() {
                return;
            }
        }
        let response = match serde_json::from_slice::<Value>(&bytes) {
            Err(error) => Refusal::new("bad-json", error.to_string()).to_json(),
            Ok(request) => {
                let mut guard = authority
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.handle(&mut session, &request)
            }
        };
        if writeln!(writer, "{response}").is_err() || writer.flush().is_err() {
            return;
        }
    }
}

pub fn run(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(parsed) => parsed,
        Err(message) => {
            println!(
                "{}",
                json!({"ok": false, "role": "daemon", "error": "bad-arguments", "message": message})
            );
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
    #[cfg(windows)]
    let mut parsed = parsed;
    #[cfg(windows)]
    if parsed.socket.as_os_str().is_empty() {
        parsed.socket = match default_endpoint(&parsed.root, &parsed.state_dir) {
            Ok(endpoint) => endpoint,
            Err(message) => {
                println!(
                    "{}",
                    json!({"ok": false, "role": "daemon", "error": "bind-failed", "message": message})
                );
                return 3;
            }
        };
    }
    platform::run(parsed, authority)
}

fn ready(parsed: &DaemonArgs, authority: &Authority) {
    let record = authority.record().ok();
    println!(
        "{}",
        json!({
            "ok": true, "role": "daemon", "ready": true,
            "pid": std::process::id(), "socket": parsed.socket,
            "epoch": record.as_ref().map(|r| r.epoch),
            "phase": record.as_ref().map(|r| r.phase.clone()),
        })
    );
    let _ = std::io::stdout().flush();
}
fn bind_failed(error: std::io::Error) -> i32 {
    println!(
        "{}",
        json!({"ok": false, "role": "daemon", "error": "bind-failed", "message": error.to_string()})
    );
    3
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_pipe_policy_rejects_remote_aliases_and_nested_names() {
        for name in [
            r"\\.\pipe\openbuff-authority-a_9-z",
            r"\\.\pipe\openbuff-authority-A",
        ] {
            assert!(validate_pipe_name(Path::new(name)).is_ok());
        }
        for name in [
            r"\\host\pipe\openbuff-authority-a",
            r"\\?\pipe\openbuff-authority-a",
            r"\\.\pipe\other-a",
            r"\\.\pipe\openbuff-authority-",
            r"\\.\pipe\openbuff-authority-a\b",
            r"//./pipe/openbuff-authority-a",
            r"\\.\pipe\openbuff-authority-é",
        ] {
            assert!(validate_pipe_name(Path::new(name)).is_err(), "{name}");
        }
        assert!(validate_pipe_name(Path::new(&format!(
            r"\\.\pipe\openbuff-authority-{}",
            "a".repeat(129)
        )))
        .is_err());
    }
    #[test]
    fn request_cap_includes_newline_and_partial_eof_never_dispatches() {
        let mut too_large = vec![b' '; MAX_LINE_BYTES];
        too_large.push(b'\n');
        assert!(read_line(&mut &too_large[..]).unwrap().unwrap().is_err());
        let mut exact = vec![b' '; MAX_LINE_BYTES - 1];
        exact.push(b'\n');
        assert_eq!(
            read_line(&mut &exact[..]).unwrap().unwrap().unwrap().len(),
            MAX_LINE_BYTES
        );
        assert_eq!(
            read_line(&mut &b"{}"[..]).unwrap_err().kind(),
            std::io::ErrorKind::UnexpectedEof
        );
        assert!(read_line(&mut &b""[..]).unwrap().is_none());
    }
}
