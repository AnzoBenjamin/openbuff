//! Request-local cancellation and monotonic deadlines. Publication has one
//! atomic linearization point after the host's authority fence is acquired.
use serde_json::Value;
use std::cell::RefCell;
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub struct RequestContext(Arc<Control>);
struct Control {
    // 0 running, 1 committing, 2 committed, 3 cancelled.
    phase: AtomicU8,
    deadline: Option<Instant>,
    publication: Option<Arc<dyn PublicationFence>>,
    #[cfg(test)]
    stage_hook: Option<Arc<dyn Fn() + Send + Sync>>,
}
pub trait PublicationFence: Send + Sync {
    fn run(&self, commit: &mut dyn FnMut() -> Result<(), String>) -> Result<(), String>;
}
thread_local! { static CURRENT:RefCell<Option<RequestContext>>=const { RefCell::new(None) }; }
pub struct ContextGuard(Option<RequestContext>);
impl Drop for ContextGuard {
    fn drop(&mut self) {
        CURRENT.with(|slot| *slot.borrow_mut() = self.0.take());
    }
}
impl RequestContext {
    pub fn from_params(params: &Value) -> Result<Self, String> {
        let deadline = match params.get("deadlineMs") {
            None | Some(Value::Null) => None,
            Some(value) => {
                let end = value
                    .as_f64()
                    .filter(|v| v.is_finite() && *v >= 0.0)
                    .ok_or("Invalid deadlineMs")?;
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs_f64()
                    * 1000.0;
                Some(
                    Instant::now()
                        + Duration::from_secs_f64(((end - now).max(0.0) / 1000.0).min(86400.0)),
                )
            }
        };
        Ok(Self(Arc::new(Control {
            phase: AtomicU8::new(0),
            deadline,
            publication: None,
            #[cfg(test)]
            stage_hook: None,
        })))
    }
    pub fn with_publication(mut self, publication: Arc<dyn PublicationFence>) -> Self {
        Arc::get_mut(&mut self.0)
            .expect("unshared request context")
            .publication = Some(publication);
        self
    }
    #[cfg(test)]
    pub(crate) fn with_stage_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        Arc::get_mut(&mut self.0).unwrap().stage_hook = Some(hook);
        self
    }
    #[cfg(test)]
    pub(crate) fn stage_hook(&self) {
        if let Some(hook) = &self.0.stage_hook {
            hook();
        }
    }
    pub fn enter(&self) -> ContextGuard {
        ContextGuard(CURRENT.with(|slot| slot.replace(Some(self.clone()))))
    }
    pub fn check(&self) -> Result<(), String> {
        match self.0.phase.load(Ordering::Acquire) {
            1 => return Ok(()),
            3 => return Err("Request cancelled".into()),
            _ => {}
        }
        if self.0.deadline.is_some_and(|end| Instant::now() >= end) {
            return Err("Request deadline exceeded".into());
        }
        Ok(())
    }
    pub fn cancel(&self) -> bool {
        self.0
            .phase
            .compare_exchange(0, 3, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
    fn execute<T>(
        &self,
        terminal: bool,
        action: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        self.check()?;
        let mut action = Some(action);
        let mut value = None;
        let mut execute = || {
            self.check()?;
            if terminal {
                match self
                    .0
                    .phase
                    .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
                {
                    Ok(_) => {}
                    Err(3) => return Err("Request cancelled".into()),
                    Err(2) => {}
                    Err(_) => return Err("Request publication already running".into()),
                }
            }
            let result = action.take().ok_or("Publication fence invoked twice")?();
            if terminal {
                self.0
                    .phase
                    .store(if result.is_ok() { 2 } else { 0 }, Ordering::Release);
            }
            value = Some(result?);
            Ok(())
        };
        match &self.0.publication {
            Some(fence) => fence.run(&mut execute)?,
            None => execute()?,
        }
        value.ok_or_else(|| "Publication fence did not commit".into())
    }
    pub fn commit<T>(&self, action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.execute(true, action)
    }
}
pub fn current() -> Option<RequestContext> {
    CURRENT.with(|slot| slot.borrow().clone())
}
pub fn checkpoint() -> Result<(), String> {
    current().map_or(Ok(()), |ctx| ctx.check())
}
pub fn commit<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match current() {
        Some(ctx) => ctx.commit(action),
        None => action(),
    }
}
/// Watch ingestion is durable, but does not complete the caller's publication.
pub fn journal_commit<T>(action: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    match current() {
        Some(ctx) => ctx.execute(false, action),
        None => action(),
    }
}
pub fn sqlite_progress(
    conn: &mut rusqlite::Connection,
    context: &RequestContext,
) -> Result<(), String> {
    let context = context.clone();
    conn.busy_handler(Some(sqlite_busy))
        .map_err(|e| e.to_string())?;
    conn.progress_handler(1000, Some(move || context.check().is_err()))
        .map_err(|e| e.to_string())
}
pub fn clear_sqlite_progress(conn: &mut rusqlite::Connection) -> Result<(), String> {
    conn.progress_handler(0, None::<fn() -> bool>)
        .map_err(|e| e.to_string())
}
pub fn sqlite_busy(attempt: i32) -> bool {
    if attempt >= 5000 || checkpoint().is_err() {
        return false;
    }
    std::thread::park_timeout(Duration::from_millis(2));
    true
}
pub fn read_file(path: &std::path::Path, limit: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    checkpoint()?;
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        checkpoint()?;
        let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(result);
        }
        if result.len() + n > limit {
            return Err("Source file exceeds indexing limit".into());
        }
        result.extend_from_slice(&buffer[..n]);
    }
}
