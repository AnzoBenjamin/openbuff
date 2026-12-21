//! Host-owned bounded stdout/stderr capture. Target bytes are evidence, not control.
//! No child-visible output path or caller-scripted log replay participates.

use crate::exec::control;
use std::io::{self, Read};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::Stdio;
use std::sync::{
    Arc, Mutex,
    mpsc::{self, Receiver},
};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const STREAMS: [&str; 2] = ["stdout", "stderr"];
const RETAINED_BYTES_PER_STREAM: usize = 16 * 1024;
const READ_CHUNK_BYTES: usize = 8 * 1024;
const READER_JOIN_TIMEOUT: Duration = Duration::from_millis(100);

struct StreamObservation {
    stream: &'static str,
    data: Vec<u8>,
    seen_bytes: u64,
    sha256: String,
    truncated: bool,
    complete: bool,
}

impl StreamObservation {
    fn into_frame(
        self,
        nonce: &str,
        plan_digest: &str,
        artifact_sha256: &str,
        scope_id: &str,
    ) -> serde_json::Value {
        let data = self
            .data
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        serde_json::json!({
            "type": "tool-output",
            "nonce": nonce,
            "planDigest": plan_digest,
            "artifactSha256": artifact_sha256,
            "scopeId": scope_id,
            "stream": self.stream,
            "encoding": "hex",
            "data": data,
            "retainedBytes": self.data.len(),
            "seenBytes": self.seen_bytes,
            "sha256": self.sha256,
            "truncated": self.truncated,
            "complete": self.complete,
        })
    }
}

pub struct HostOutputCapture {
    stdio: [Option<Stdio>; 2],
    readers: Vec<JoinHandle<Result<StreamObservation, String>>>,
    limit_exceeded: Arc<Mutex<bool>>,
    capture_complete: Receiver<&'static str>,
}

impl HostOutputCapture {
    /// A zero count no longer receives mutable writers. The chosen authority is
    /// part of the already-authenticated plan; no environment variable selects it.
    pub fn create(plan: &crate::exec::plan::NativePlan) -> Result<Option<Self>, String> {
        if plan.output_limits.authority == "unavailable" {
            return Ok(None);
        }
        if plan.output_limits.authority != "host-spool" {
            return Err("native output authority is unsupported".into());
        }
        let limit_exceeded = Arc::new(Mutex::new(false));
        let (reports, capture_complete) = mpsc::channel();
        let mut stdio = [None, None];
        let mut readers = Vec::new();
        for (index, stream) in STREAMS.into_iter().enumerate() {
            let (manager, target) = UnixStream::pair().map_err(|e| e.to_string())?;
            manager
                .set_read_timeout(Some(READER_JOIN_TIMEOUT))
                .map_err(|e| e.to_string())?;
            let retain = usize::try_from(plan.output_limits.max_retained_bytes)
                .unwrap_or(usize::MAX)
                .min(RETAINED_BYTES_PER_STREAM);
            let shared_limit = Arc::clone(&limit_exceeded);
            let finished = reports.clone();
            readers.push(
                thread::Builder::new()
                    .name(format!("verification-output-{stream}"))
                    .spawn(move || {
                        let result = (|| {
                            let decoded = read_stream(manager, stream, retain, shared_limit);
                            let _ = finished.send(stream);
                            decoded
                        })();
                        result
                    })
                    .map_err(|e| e.to_string())?,
            );
            stdio[index] = Some(Stdio::from(OwnedFd::from(target)));
        }
        drop(reports);
        Ok(Some(Self {
            stdio,
            readers,
            limit_exceeded,
            capture_complete,
        }))
    }

    /// Move each writer into the native bwrap child, never to an arbitrary path.
    pub fn attach(&mut self, command: &mut std::process::Command) {
        if let Some(stdout) = self.stdio[0].take() {
            command.stdout(stdout);
        }
        if let Some(stderr) = self.stdio[1].take() {
            command.stderr(stderr);
        }
    }

    pub fn limit_exceeded(&self) -> bool {
        self.limit_exceeded.lock().map(|flag| *flag).unwrap_or(true)
    }

    /// Bounded EOF joins happen only after owned process cleanup. A stuck or
    /// failed reader leaves complete=false; native observation never guesses.
    pub fn finish(
        self,
        nonce: &str,
        plan_digest: &str,
        artifact_sha256: &str,
        scope_id: &str,
    ) -> Vec<serde_json::Value> {
        let mut observations = Vec::new();
        for reader in self.readers {
            let remaining = self
                .capture_complete
                .recv_timeout(READER_JOIN_TIMEOUT * 2)
                .is_ok();
            let observation = if remaining {
                match reader.join() {
                    Ok(Ok(value)) => value,
                    _ => StreamObservation {
                        stream: "unknown",
                        data: Vec::new(),
                        seen_bytes: 0,
                        sha256: String::new(),
                        truncated: true,
                        complete: false,
                    },
                }
            } else {
                let _ = reader.thread().id();
                StreamObservation {
                    stream: "unknown",
                    data: Vec::new(),
                    seen_bytes: 0,
                    sha256: String::new(),
                    truncated: true,
                    complete: false,
                }
            };
            observations.push(observation);
        }
        observations
            .into_iter()
            .map(|o| o.into_frame(nonce, plan_digest, artifact_sha256, scope_id))
            .collect()
    }
}

fn read_stream(
    mut reader: UnixStream,
    stream: &'static str,
    retain: usize,
    shared_limit: Arc<Mutex<bool>>,
) -> Result<StreamObservation, String> {
    let mut data = Vec::new();
    // Hash only the actual bounded bytes read, not a prefix-derived digest.
    let mut observed = Vec::new();
    let mut seen_bytes = 0u64;
    let mut truncated = false;
    let mut complete = false;
    let mut chunk = [0u8; READ_CHUNK_BYTES];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => {
                complete = true;
                break;
            }
            Ok(count) => {
                let bytes = &chunk[..count];
                seen_bytes = seen_bytes.saturating_add(count as u64);
                observed.extend_from_slice(bytes);
                if data.len() < retain {
                    data.extend_from_slice(&bytes[..(retain - data.len()).min(count)]);
                }
                if count > retain || seen_bytes > retain as u64 {
                    truncated = true;
                    if let Ok(mut flag) = shared_limit.lock() {
                        *flag = true;
                    }
                    break;
                }
            }
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut
                    || error.kind() == io::ErrorKind::Interrupted =>
            {
                if shared_limit.lock().map(|flag| *flag).unwrap_or(true) {
                    truncated = true;
                    break;
                }
            }
            Err(error) => return Err(format!("{stream} reader failed: {error}")),
        }
    }
    Ok(StreamObservation {
        stream,
        data,
        seen_bytes,
        sha256: control::sha256(&observed),
        truncated,
        complete,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn exact_bytes_split_streams_and_exceeding_a_bound_is_explicit() {
        let (manager, mut target) = UnixStream::pair().unwrap();
        target.write_all(b"stdout observation\0\xff").unwrap();
        drop(target);
        let observation = read_stream(manager, "stdout", 64, Arc::new(Mutex::new(false))).unwrap();
        assert!(observation.complete);
        assert!(!observation.truncated);
        assert_eq!(observation.data, b"stdout observation\0\xff");
        assert_eq!(observation.seen_bytes, 20);
        assert_eq!(
            observation.sha256,
            control::sha256(b"stdout observation\0\xff")
        );

        let (manager, mut target) = UnixStream::pair().unwrap();
        let excessive = vec![b'x'; 64];
        target.write_all(&excessive).unwrap();
        drop(target);
        let limit = Arc::new(Mutex::new(false));
        let observation = read_stream(manager, "stderr", 7, Arc::clone(&limit)).unwrap();
        assert!(!observation.complete);
        assert!(observation.truncated);
        assert_eq!(observation.data.len(), 7);
        assert_eq!(observation.seen_bytes, 64);
        assert!(*limit.lock().unwrap());
    }
}
