//! Persistent path-affine parsing workers. The bounded input queues and each
//! worker's bounded tree cache survive batches and generation publications.
use super::{compute_file, ParseCacheEntry};
use crate::control::{checkpoint, current, RequestContext};
use rusqlite::Connection;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

type Answer = Result<ParseCacheEntry, String>;
struct Job {
    path: String,
    text: String,
    scope: String,
    context: Option<RequestContext>,
    reply: mpsc::SyncSender<Answer>,
}
pub struct ParseTask(mpsc::Receiver<Answer>);
impl ParseTask {
    pub fn wait(self) -> Answer {
        loop {
            checkpoint()?;
            match self.0.recv_timeout(Duration::from_millis(5)) {
                Ok(answer) => return answer,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => return Err("Parser worker stopped".into()),
            }
        }
    }
}
#[derive(Default)]
struct Metrics {
    running: AtomicUsize,
    peak: AtomicUsize,
}
pub struct ParserPool {
    senders: Vec<mpsc::SyncSender<Job>>,
    threads: Vec<std::thread::JoinHandle<()>>,
    metrics: Arc<Metrics>,
}
impl ParserPool {
    pub fn new(limit: usize) -> Self {
        let limit = limit.clamp(1, 8);
        let metrics = Arc::new(Metrics::default());
        let mut senders = Vec::new();
        let mut threads = Vec::new();
        for i in 0..limit {
            let (sender, receiver) = mpsc::sync_channel::<Job>(2);
            let metrics = metrics.clone();
            threads.push(
                std::thread::Builder::new()
                    .name(format!("intelligence-parser-{i}"))
                    .spawn(move || {
                        // This connection owns only ephemeral incremental trees. Durable
                        // cache lookup and installation happen on the publisher connection.
                        let conn = Connection::open_in_memory().expect("parser state connection");
                        while let Ok(job) = receiver.recv() {
                            let _guard = job.context.as_ref().map(RequestContext::enter);
                            let running = metrics.running.fetch_add(1, Ordering::AcqRel) + 1;
                            metrics.peak.fetch_max(running, Ordering::AcqRel);
                            let result = compute_file(&conn, &job.path, &job.text, &job.scope);
                            // A cancelled requester may drop the receiver. The worker is
                            // still occupied until parsing returns; no replacement runs.
                            let _ = job.reply.send(result);
                            metrics.running.fetch_sub(1, Ordering::AcqRel);
                        }
                    })
                    .expect("start parser worker"),
            );
            senders.push(sender);
        }
        Self {
            senders,
            threads,
            metrics,
        }
    }
    pub fn submit(&self, path: String, text: String, scope: String) -> Result<ParseTask, String> {
        // FNV has stable path affinity across processes and parser batches.
        let mut hash = 14695981039346656037u64;
        for b in scope.bytes().chain(path.bytes()) {
            hash = (hash ^ u64::from(b)).wrapping_mul(1099511628211);
        }
        let sender = &self.senders[hash as usize % self.senders.len()];
        let (reply, receiver) = mpsc::sync_channel(1);
        let mut job = Job {
            path,
            text,
            scope,
            context: current(),
            reply,
        };
        loop {
            checkpoint()?;
            match sender.try_send(job) {
                Ok(()) => return Ok(ParseTask(receiver)),
                Err(mpsc::TrySendError::Full(pending)) => {
                    job = pending;
                    std::thread::park_timeout(Duration::from_millis(2));
                }
                Err(_) => return Err("Parser worker stopped".into()),
            }
        }
    }
    pub fn limit(&self) -> usize {
        self.senders.len()
    }
    pub fn peak(&self) -> usize {
        self.metrics.peak.load(Ordering::Acquire)
    }
}
impl Default for ParserPool {
    fn default() -> Self {
        Self::new(
            std::thread::available_parallelism()
                .map_or(2, usize::from)
                .clamp(2, 8),
        )
    }
}
impl Drop for ParserPool {
    fn drop(&mut self) {
        self.senders.clear();
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}
