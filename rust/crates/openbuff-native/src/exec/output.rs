//! Host-owned bounded stdout/stderr capture. Target bytes are evidence, not control.
//! No child-visible output path or caller-scripted log replay participates.

use crate::exec::control;
use std::io::{self, Read};
use std::os::fd::OwnedFd;
use std::os::unix::net::UnixStream;
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};

const STREAMS: [&str; 2] = ["stdout", "stderr"];
const RETAINED_BYTES_PER_STREAM: usize = 16 * 1024;
const READ_CHUNK_BYTES: usize = 8 * 1024;
const READER_POLL_INTERVAL: Duration = Duration::from_millis(100);
const CAPTURE_FINISH_TIMEOUT: Duration = Duration::from_millis(200);

type StreamReport = (usize, Result<StreamObservation, String>);

struct StreamObservation {
    stream: &'static str,
    data: Vec<u8>,
    seen_bytes: u64,
    sha256: String,
    truncated: bool,
    complete: bool,
}

impl StreamObservation {
    fn incomplete(stream: &'static str) -> Self {
        Self {
            stream,
            data: Vec::new(),
            seen_bytes: 0,
            sha256: String::new(),
            truncated: true,
            complete: false,
        }
    }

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
    limit_exceeded: Arc<Mutex<bool>>,
    stop_readers: Arc<AtomicBool>,
    capture_complete: Receiver<StreamReport>,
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
        let (reports, capture_complete) = mpsc::channel();
        let mut capture = Self {
            stdio: [None, None],
            limit_exceeded: Arc::new(Mutex::new(false)),
            stop_readers: Arc::new(AtomicBool::new(false)),
            capture_complete,
        };
        let retain = usize::try_from(plan.output_limits.max_retained_bytes)
            .unwrap_or(usize::MAX)
            .min(RETAINED_BYTES_PER_STREAM);
        for (index, stream) in STREAMS.into_iter().enumerate() {
            let (manager, target) = UnixStream::pair().map_err(|e| e.to_string())?;
            manager
                .set_read_timeout(Some(READER_POLL_INTERVAL))
                .map_err(|e| e.to_string())?;
            let shared_limit = Arc::clone(&capture.limit_exceeded);
            let stop = Arc::clone(&capture.stop_readers);
            let finished = reports.clone();
            thread::Builder::new()
                .name(format!("verification-output-{stream}"))
                .spawn(move || {
                    let result = read_stream(manager, stream, retain, shared_limit, &stop);
                    let _ = finished.send((index, result));
                })
                .map_err(|e| e.to_string())?;
            capture.stdio[index] = Some(Stdio::from(OwnedFd::from(target)));
        }
        Ok(Some(capture))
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

    /// Wait for EOF reports only after owned process cleanup, with one deadline
    /// for both streams. A missing or failed report leaves that stream incomplete.
    pub fn finish(
        self,
        nonce: &str,
        plan_digest: &str,
        artifact_sha256: &str,
        scope_id: &str,
    ) -> Vec<serde_json::Value> {
        let deadline = Instant::now() + CAPTURE_FINISH_TIMEOUT;
        let mut observations = STREAMS.map(StreamObservation::incomplete);
        for _ in STREAMS {
            match self
                .capture_complete
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok((index, Ok(observation))) => observations[index] = observation,
                Ok((_, Err(_))) => (),
                Err(_) => break,
            }
        }
        drop(self);
        observations
            .into_iter()
            .map(|o| o.into_frame(nonce, plan_digest, artifact_sha256, scope_id))
            .collect()
    }
}

impl Drop for HostOutputCapture {
    fn drop(&mut self) {
        // Readers check this before each read; the socket timeout wakes idle ones.
        self.stop_readers.store(true, Ordering::Relaxed);
    }
}

fn read_stream(
    mut reader: UnixStream,
    stream: &'static str,
    retain: usize,
    shared_limit: Arc<Mutex<bool>>,
    stop: &AtomicBool,
) -> Result<StreamObservation, String> {
    let mut data = Vec::new();
    // Hash only the actual bounded bytes read, not a prefix-derived digest.
    let mut observed = Vec::new();
    let mut seen_bytes = 0u64;
    let mut complete = false;
    let mut chunk = [0u8; READ_CHUNK_BYTES];
    while !stop.load(Ordering::Relaxed) {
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
        truncated: !complete,
        complete,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn finish_preserves_stderr_when_stdout_never_reaches_eof() {
        let (reports, capture_complete) = mpsc::channel();
        let capture = HostOutputCapture {
            stdio: [None, None],
            limit_exceeded: Arc::new(Mutex::new(false)),
            stop_readers: Arc::new(AtomicBool::new(false)),
            capture_complete,
        };

        // Queue stderr before finish, so delivery does not depend on scheduling.
        let (stderr, mut stderr_writer) = UnixStream::pair().unwrap();
        stderr_writer.write_all(b"done").unwrap();
        drop(stderr_writer);
        let result = read_stream(
            stderr,
            "stderr",
            64,
            Arc::clone(&capture.limit_exceeded),
            &capture.stop_readers,
        );
        reports.send((1, result)).unwrap();

        let (stdout, stdout_writer) = UnixStream::pair().unwrap();
        stdout.set_read_timeout(Some(READER_POLL_INTERVAL)).unwrap();
        let shared_limit = Arc::clone(&capture.limit_exceeded);
        let stop = Arc::clone(&capture.stop_readers);
        let (stopped, reader_stopped) = mpsc::channel();
        thread::spawn(move || {
            let result = read_stream(stdout, "stdout", 64, shared_limit, &stop);
            let _ = reports.send((0, result));
            stopped.send(()).unwrap();
        });

        let observations = capture.finish("nonce", "plan", "artifact", "scope");
        assert_eq!(observations.len(), 2);
        assert_eq!(observations[0]["stream"], "stdout");
        assert_eq!(observations[0]["complete"], false);
        assert_eq!(observations[0]["truncated"], true);
        assert_eq!(observations[1]["stream"], "stderr");
        assert_eq!(observations[1]["complete"], true);
        assert_eq!(observations[1]["truncated"], false);
        assert_eq!(observations[1]["data"], "646f6e65");

        // The reader must exit even while its writer is still open.
        reader_stopped.recv_timeout(Duration::from_secs(5)).unwrap();
        drop(stdout_writer);
    }

    #[test]
    fn exact_bytes_split_streams_and_exceeding_a_bound_is_explicit() {
        let stop = AtomicBool::new(false);
        let (manager, mut target) = UnixStream::pair().unwrap();
        target.write_all(b"stdout observation\0\xff").unwrap();
        drop(target);
        let observation =
            read_stream(manager, "stdout", 64, Arc::new(Mutex::new(false)), &stop).unwrap();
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
        let observation = read_stream(manager, "stderr", 7, Arc::clone(&limit), &stop).unwrap();
        assert!(!observation.complete);
        assert!(observation.truncated);
        assert_eq!(observation.data.len(), 7);
        assert_eq!(observation.seen_bytes, 64);
        assert!(*limit.lock().unwrap());
    }
}
