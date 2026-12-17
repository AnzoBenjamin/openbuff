//! Bounded native execution with independent snapshot readers and a serialized
//! publisher. Cancellation admission never waits for either execution lock.
use crate::control::{checkpoint, RequestContext};
use crate::query::readers::ReadView;
use crate::query::{IntelligenceEngine, ScopedHandle};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::Duration;
#[cfg(test)]
mod tests;

struct Active {
    owner: String,
    handle: String,
    request: String,
    operation: Option<String>,
    context: RequestContext,
}
struct Registry {
    views: BTreeMap<String, ReadView>,
    active: Vec<Active>,
    cancelled: BTreeMap<(String, String, String), std::time::Instant>,
    disconnected: std::collections::BTreeSet<String>,
}
struct Readers {
    idle: Vec<IntelligenceEngine>,
    active: usize,
    failed: bool,
}
/// Clone this host, rather than placing it behind another long-held mutex.
#[derive(Clone)]
pub struct IntelligenceRuntime(Arc<Inner>);
struct Inner {
    publisher: Mutex<IntelligenceEngine>,
    registry: Mutex<Registry>,
    readers: Mutex<Readers>,
    available: Condvar,
    limit: usize,
    publisher_queue: crate::scheduler::Scheduler,
    reader_queue: crate::scheduler::Scheduler,
}
struct ActiveGuard {
    inner: Arc<Inner>,
    owner: String,
    request: String,
}
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.inner.registry.lock() {
            registry
                .active
                .retain(|a| a.owner != self.owner || a.request != self.request);
        }
    }
}
impl IntelligenceRuntime {
    pub fn new(engine: IntelligenceEngine) -> Result<Self, String> {
        // Read-only connections are opened exactly once, without schemas,
        // recovery, watcher installation or restart counter effects.
        let mut idle = Vec::new();
        let limit = std::thread::available_parallelism()
            .map_or(2, usize::from)
            .clamp(2, 4);
        for _ in 0..limit {
            idle.push(engine.open_reader()?);
        }
        let runtime = Self(Arc::new(Inner {
            publisher: Mutex::new(engine),
            registry: Mutex::new(Registry {
                views: BTreeMap::new(),
                active: Vec::new(),
                cancelled: BTreeMap::new(),
                disconnected: std::collections::BTreeSet::new(),
            }),
            readers: Mutex::new(Readers {
                idle,
                active: 0,
                failed: false,
            }),
            available: Condvar::new(),
            limit,
            publisher_queue: crate::scheduler::Scheduler::new(1),
            reader_queue: crate::scheduler::Scheduler::new(limit),
        }));
        Ok(runtime)
    }
    fn publisher(&self) -> Result<MutexGuard<'_, IntelligenceEngine>, String> {
        loop {
            checkpoint()?;
            match self.0.publisher.try_lock() {
                Ok(guard) => return Ok(guard),
                Err(std::sync::TryLockError::Poisoned(_)) => {
                    return Err("Intelligence publisher unavailable".into())
                }
                Err(_) => std::thread::park_timeout(Duration::from_millis(2)),
            }
        }
    }
    fn publish_views(&self, engine: &mut IntelligenceEngine) -> Result<(), String> {
        let views = engine.capture_views()?;
        let mut registry = self
            .0
            .registry
            .lock()
            .map_err(|_| "Request registry unavailable")?;
        registry.views = views
            .into_iter()
            .map(|view| (view.handle.handle_id.clone(), view))
            .collect();
        let handles: std::collections::BTreeSet<_> = registry.views.keys().cloned().collect();
        registry
            .disconnected
            .retain(|owner| handles.contains(owner));
        Ok(())
    }
    pub fn issue_scoped_handle(
        &self,
        client: &str,
        root: &str,
        repository: &str,
        worktree: &str,
        ttl: i64,
    ) -> Result<ScopedHandle, String> {
        let mut publisher = self.publisher()?;
        let handle = publisher.issue_scoped_handle(client, root, repository, worktree, ttl);
        self.publish_views(&mut publisher)?;
        Ok(handle)
    }
    pub fn renew_host_handle(&self, handle: &str) -> Result<(), String> {
        let mut registry = self
            .0
            .registry
            .lock()
            .map_err(|_| "Request registry unavailable")?;
        let view = registry
            .views
            .get_mut(handle)
            .ok_or("Unknown scoped handle")?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        view.handle.expires_at_ms = now.saturating_add(3_600_000);
        Ok(())
    }
    pub fn refresh_views(&self) -> Result<(), String> {
        let mut publisher = self.publisher()?;
        self.publish_views(&mut publisher)
    }
    pub fn shutdown_requested(&self) -> bool {
        self.0
            .publisher
            .try_lock()
            .is_ok_and(|p| p.shutdown_requested())
    }
    pub fn cancel_owner(&self, owner: &str) {
        if let Ok(mut registry) = self.0.registry.lock() {
            registry.disconnected.insert(owner.into());
            for a in &registry.active {
                if a.owner == owner {
                    a.context.cancel();
                }
            }
        }
    }
    pub fn dispatch_v2(&self, method: &str, params: Value) -> Result<Value, String> {
        let owner = params["handle"]
            .as_str()
            .ok_or("Missing scoped handle")?
            .to_owned();
        self.dispatch_owned(&owner, method, params)
    }
    /// `owner` is server-derived: a connection handle or authenticated ticket.
    pub fn dispatch_owned(
        &self,
        owner: &str,
        method: &str,
        mut params: Value,
    ) -> Result<Value, String> {
        let handle = params["handle"]
            .as_str()
            .ok_or("Missing scoped handle")?
            .to_owned();
        let context =
            crate::control::current().map_or_else(|| RequestContext::from_params(&params), Ok)?;
        context.check()?;
        let _entered = context.enter();
        let request = params["requestId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| {
                static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                format!(
                    "native-{}",
                    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                )
            });
        if request.is_empty() || request.len() > 128 {
            return Err("Invalid requestId".into());
        }
        {
            let mut registry = self
                .0
                .registry
                .lock()
                .map_err(|_| "Request registry unavailable")?;
            if method != "release" && registry.disconnected.contains(owner) {
                return Err("Request cancelled: owner disconnected".into());
            }
            let view = registry
                .views
                .get_mut(&handle)
                .ok_or("Unknown or expired scoped handle")?;
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            if view.handle.expires_at_ms <= now {
                return Err("Scoped handle expired due to idle timeout".into());
            }
            view.handle.expires_at_ms = now.saturating_add(300_000);
            registry
                .cancelled
                .retain(|_, time| time.elapsed() < Duration::from_secs(300));
            if method == "cancel"
                && (params["targetRequestId"].is_string() || params["operationId"].is_string())
            {
                let target = params["targetRequestId"].as_str();
                let operation = params["operationId"].as_str();
                if target.is_none() && operation.is_none() {
                    return Err("cancel requires targetRequestId or operationId".into());
                }
                let mut cancelled = false;
                for a in &registry.active {
                    if a.owner == owner
                        && a.handle == handle
                        && (target.is_some_and(|id| a.request == id)
                            || operation.is_some_and(|id| a.operation.as_deref() == Some(id)))
                    {
                        cancelled |= a.context.cancel();
                    }
                }
                if let Some(target) = target {
                    if registry.cancelled.len() >= 256 {
                        registry.cancelled.pop_first();
                    }
                    registry.cancelled.insert(
                        (owner.into(), handle.clone(), target.into()),
                        std::time::Instant::now(),
                    );
                }
                return Ok(
                    json!({"state":"completed","cancelled":cancelled,"targetRequestId":target}),
                );
            }
            if registry
                .cancelled
                .contains_key(&(owner.into(), handle.clone(), request.clone()))
            {
                return Err("Request cancelled".into());
            }
            if registry
                .active
                .iter()
                .any(|a| a.owner == owner && a.request == request)
            {
                return Err("Duplicate active requestId".into());
            }
            if registry.active.len() >= 64 {
                return Err("Native request queue full".into());
            }
            registry.active.push(Active {
                owner: owner.into(),
                handle: handle.clone(),
                request: request.clone(),
                operation: params["operationId"].as_str().map(str::to_owned),
                context: context.clone(),
            });
        }
        let _active = ActiveGuard {
            inner: self.0.clone(),
            owner: owner.into(),
            request,
        };
        if matches!(method, "query" | "lookup_files") {
            let _read_permit = self.0.reader_queue.enter(owner)?;
            let mut reader = self.acquire_reader()?;
            let result = (|| {
                let conservative = match self.0.publisher.try_lock() {
                    Ok(mut publisher) => {
                        let admitted = self
                            .0
                            .registry
                            .lock()
                            .map_err(|_| "Request registry unavailable")?
                            .views
                            .get(&handle)
                            .cloned()
                            .ok_or("Unknown scoped handle")?
                            .handle;
                        publisher.renew_admitted_handle(admitted);
                        self.publish_views(&mut publisher)?;
                        let view = self
                            .0
                            .registry
                            .lock()
                            .map_err(|_| "Request registry unavailable")?
                            .views
                            .get(&handle)
                            .cloned()
                            .ok_or("Unknown scoped handle")?;
                        reader.reserve_read(&view)?;
                        false
                    }
                    Err(std::sync::TryLockError::WouldBlock) => {
                        let view = self
                            .0
                            .registry
                            .lock()
                            .map_err(|_| "Request registry unavailable")?
                            .views
                            .get(&handle)
                            .cloned()
                            .ok_or("Unknown scoped handle")?;
                        reader.reserve_read(&view)?;
                        true
                    }
                    Err(_) => return Err("Intelligence publisher unavailable".into()),
                };
                params["_stagingRead"] = json!(conservative);
                reader.dispatch_v2(method, params)
            })();
            if result.is_ok() {
                if let Ok(mut publisher) = self.0.publisher.try_lock() {
                    if publisher.merge_reader_graph(&reader).is_ok() {
                        let _ = self.publish_views(&mut publisher);
                    }
                }
            }
            self.release_reader(reader);
            return result;
        }
        // Reserve a reader before publisher admission; cancellation of a queued
        // request cannot hold the publication fence or steal a running permit.
        let _read_permit = if method == "query_current" {
            Some(self.0.reader_queue.enter(owner)?)
        } else {
            None
        };
        let mut reader = if method == "query_current" {
            Some(self.acquire_reader()?)
        } else {
            None
        };
        let result = (|| {
            let _publication_permit = self.0.publisher_queue.enter(owner)?;
            let mut publisher = self.publisher()?;
            let view = self
                .0
                .registry
                .lock()
                .map_err(|_| "Request registry unavailable")?
                .views
                .get(&handle)
                .cloned()
                .ok_or("Unknown or expired scoped handle")?;
            publisher.renew_admitted_handle(view.handle);
            let result = publisher.dispatch_v2(
                if method == "query_current" {
                    "reconcile"
                } else {
                    method
                },
                params.clone(),
            );
            // Even failed reconciliation can have observed unjournaled watch
            // events. Capture those masks so old facts never look verified.
            self.publish_views(&mut publisher)?;
            let barrier = result?;
            if let Some(reader) = reader.as_mut() {
                if barrier["state"] != "completed" || barrier["committed"] == false {
                    return Err("Source query could not reach its reconciliation barrier".into());
                }
                let view = self
                    .0
                    .registry
                    .lock()
                    .map_err(|_| "Request registry unavailable")?
                    .views
                    .get(&handle)
                    .cloned()
                    .ok_or("Unknown scoped handle")?;
                reader.reserve_read(&view)?;
                drop(publisher);
                drop(_publication_permit);
                let query = reader.dispatch_v2("query", params)?;
                return Ok(json!({"barrier":barrier,"query":query}));
            }
            Ok(barrier)
        })();
        if let Some(reader) = reader {
            self.release_reader(reader);
        }
        result
    }
    fn acquire_reader(&self) -> Result<IntelligenceEngine, String> {
        let mut readers = self
            .0
            .readers
            .lock()
            .map_err(|_| "Reader pool unavailable")?;
        loop {
            checkpoint()?;
            if readers.failed {
                return Err("Reader connection cleanup failed".into());
            }
            if let Some(reader) = readers.idle.pop() {
                readers.active += 1;
                reader.reader_enter();
                return Ok(reader);
            }
            readers = self
                .0
                .available
                .wait_timeout(readers, Duration::from_millis(5))
                .map_err(|_| "Reader pool unavailable")?
                .0;
        }
    }
    fn release_reader(&self, mut reader: IntelligenceEngine) {
        let reusable = reader.finish_read().is_ok();
        reader.reader_leave();
        if let Ok(mut readers) = self.0.readers.lock() {
            readers.active -= 1;
            if reusable {
                readers.idle.push(reader);
            } else {
                readers.failed = true;
            }
            self.0.available.notify_all();
        }
    }
    pub fn reader_limit(&self) -> usize {
        self.0.limit
    }
}
