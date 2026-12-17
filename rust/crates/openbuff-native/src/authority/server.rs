//! Newline JSON transport shared by private Unix sockets and local Windows
//! named pipes. Both use the same per-connection hello/session protocol.
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(any(windows, test))]
use std::path::Path;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::{
    system_clock, validate_publication_check, Authority, Refusal, Session, MAX_CONTENT_BYTES,
};
use serde_json::{json, Value};

#[cfg(unix)]
#[path = "unix_server.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows_server.rs"]
mod platform;

const MAX_LINE_BYTES: usize = MAX_CONTENT_BYTES * 2 + 64 * 1024;
const PUBLICATION_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_AUTHORIZATION_BYTES: usize = 4096;

/// Shared with the platform I/O wrappers so a trickling peer cannot restart the
/// timeout on every byte. Outside the challenge ordinary blocking I/O applies.
#[derive(Clone, Default)]
struct ChallengeDeadline(Arc<Mutex<Option<Instant>>>);
impl ChallengeDeadline {
    fn arm(&self) {
        *self.0.lock().unwrap() = Some(Instant::now() + PUBLICATION_CHECK_TIMEOUT);
    }
    fn clear(&self) {
        *self.0.lock().unwrap() = None;
    }
    fn remaining(&self) -> std::io::Result<Option<Duration>> {
        self.0
            .lock()
            .unwrap()
            .map(|end| {
                end.checked_duration_since(Instant::now()).ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "publication authorization timed out",
                    )
                })
            })
            .transpose()
    }
}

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
    read_line_bounded(reader, MAX_LINE_BYTES)
}

fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    limit: usize,
) -> std::io::Result<Option<Result<Vec<u8>, ()>>> {
    let mut line = Vec::new();
    let read = reader
        .by_ref()
        .take(limit as u64 + 1)
        .read_until(b'\n', &mut line)?;
    if read == 0 {
        return Ok(None);
    }
    if line.len() > limit {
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

fn serve<
    R: Read,
    W: Write + Send,
    A: FnOnce() -> std::io::Result<()>,
    T: FnMut(bool) -> std::io::Result<()>,
>(
    read_half: R,
    writer: W,
    authority: Arc<Mutex<Authority>>,
    authenticate: A,
    deadline: ChallengeDeadline,
    mut challenge_mode: T,
) {
    let mut reader = BufReader::new(read_half);
    let mut session = Session::default();
    let mut authenticate = Some(authenticate);
    let shared_writer = Mutex::new(writer);
    std::thread::scope(|workers| {
        let mut pending: Option<(
            std::thread::ScopedJoinHandle<'_, ()>,
            openbuff_intelligence_core::control::RequestContext,
        )> = None;
        loop {
            let bytes = match read_line(&mut reader) {
                Ok(None) | Err(_) => {
                    if let Some((thread, context)) = pending.take() {
                        context.cancel();
                        let _ = thread.join();
                    }
                    return;
                }
                Ok(Some(Err(()))) => {
                    if let Some((thread, context)) = pending.take() {
                        context.cancel();
                        let _ = thread.join();
                    }
                    let mut writer = shared_writer.lock().unwrap_or_else(|e| e.into_inner());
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
            // This authority protocol preserves reply order. The only outstanding
            // intelligence worker is joined before admitting another ordinary frame.
            if let Some((thread, _)) = pending.take() {
                let _ = thread.join();
            }
            let mut writer_guard = shared_writer.lock().unwrap_or_else(|e| e.into_inner());
            let writer = &mut *writer_guard;
            let mut close_connection = false;
            let response = match serde_json::from_slice::<Value>(&bytes) {
                Err(error) => Refusal::new("bad-json", error.to_string()).to_json(),
                Ok(request) => {
                    let mut guard = authority
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if request.get("op").and_then(Value::as_str) == Some("intelligence-v2")
                        && session.hello
                    {
                        let prepared = guard.prepare_intelligence(&request);
                        drop(guard);
                        match prepared.and_then(|work| Ok((work.context()?, work))) {
                            Ok((context, work)) => {
                                drop(writer_guard);
                                let running = context.clone();
                                let writer = &shared_writer;
                                let thread = workers.spawn(move || {
                                    let response = match work.execute_in(running) {
                                        Ok(mut value) => {
                                            value["ok"] = json!(true);
                                            value
                                        }
                                        Err(refusal) => refusal.to_json(),
                                    };
                                    let mut writer =
                                        writer.lock().unwrap_or_else(|e| e.into_inner());
                                    let _ =
                                        writeln!(writer, "{response}").and_then(|_| writer.flush());
                                });
                                pending = Some((thread, context));
                                continue;
                            }
                            Err(refusal) => refusal.to_json(),
                        }
                    } else if request.get("op").and_then(Value::as_str)
                        == Some("commit-transaction-with-publication-check")
                    {
                        match validate_publication_check(&request) {
                            Err(refusal) => refusal.to_json(),
                            Ok(()) => {
                                // Bind the challenge to the validated request, never peer
                                // callback data. The mutex stays held across this exchange.
                                let id = request["transactionId"].as_str().unwrap().to_owned();
                                let mut callback = || {
                                    deadline.arm();
                                    let result = (|| -> super::R<()> {
                                        challenge_mode(true)?;
                                        writeln!(
                                            writer,
                                            "{}",
                                            json!({"ok": true, "publicationCheck": {"transactionId": id}})
                                        )?;
                                        writer.flush()?;
                                        let bytes = read_line_bounded(
                                            &mut reader,
                                            MAX_AUTHORIZATION_BYTES,
                                        )?
                                        .and_then(Result::ok)
                                        .ok_or_else(|| {
                                            Refusal::new(
                                                "publication-check-refused",
                                                "missing or oversized publication authorization",
                                            )
                                        })?;
                                        let reply: Value =
                                            serde_json::from_slice(&bytes).map_err(|_| {
                                                Refusal::new(
                                                    "publication-check-refused",
                                                    "malformed publication authorization",
                                                )
                                            })?;
                                        if reply
                                            != json!({"op": "authorize-publication", "transactionId": id, "authorized": true})
                                        {
                                            return Err(Refusal::new(
                                            "publication-check-refused",
                                            "publication was not authorized for this transaction",
                                        ));
                                        }
                                        // Check the absolute deadline even if BufReader
                                        // already held the response or parsing took time.
                                        deadline.remaining()?;
                                        Ok(())
                                    })();
                                    let reset = challenge_mode(false);
                                    deadline.clear();
                                    if result.is_err() || reset.is_err() {
                                        close_connection = true;
                                    }
                                    result.and_then(|()| reset.map_err(Refusal::from)).map_err(
                                        |error| {
                                            Refusal::new("publication-check-refused", error.message)
                                        },
                                    )
                                };
                                guard.handle_with_publication_check(
                                    &mut session,
                                    &request,
                                    &mut callback,
                                )
                            }
                        }
                    } else {
                        guard.handle(&mut session, &request)
                    }
                }
            };
            // A refused challenge closes this connection after its terminal reply.
            // Bound that final write too, now that the authority mutex is released.
            if close_connection {
                deadline.arm();
                if challenge_mode(true).is_err() {
                    return;
                }
            }
            if writeln!(writer, "{response}").is_err()
                || writer.flush().is_err()
                || close_connection
            {
                return;
            }
        }
    });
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
