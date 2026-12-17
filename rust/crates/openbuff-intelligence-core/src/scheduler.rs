//! Bounded execution admission: round-robin owners, FIFO within each owner,
//! and an aging threshold that prevents a stream of new owners starving one.
use crate::control::checkpoint;
use std::collections::VecDeque;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
struct Waiter {
    id: u64,
    owner: String,
    since: Instant,
}
struct State {
    next: u64,
    queue: VecDeque<Waiter>,
    running: usize,
    last: Option<String>,
}
struct Inner {
    state: Mutex<State>,
    changed: Condvar,
    limit: usize,
}
#[derive(Clone)]
pub struct Scheduler(Arc<Inner>);
pub struct Permit(Arc<Inner>);
impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut s) = self.0.state.lock() {
            s.running -= 1;
            self.0.changed.notify_all();
        }
    }
}
impl Scheduler {
    pub fn new(limit: usize) -> Self {
        Self(Arc::new(Inner {
            state: Mutex::new(State {
                next: 0,
                queue: VecDeque::new(),
                running: 0,
                last: None,
            }),
            changed: Condvar::new(),
            limit: limit.max(1),
        }))
    }
    pub fn enter(&self, owner: &str) -> Result<Permit, String> {
        checkpoint()?;
        let mut state = self
            .0
            .state
            .lock()
            .map_err(|_| "Execution scheduler unavailable")?;
        if state.queue.len() >= 64 {
            return Err("Native execution queue full".into());
        }
        state.next += 1;
        let id = state.next;
        state.queue.push_back(Waiter {
            id,
            owner: owner.into(),
            since: Instant::now(),
        });
        loop {
            if let Err(error) = checkpoint() {
                state.queue.retain(|w| w.id != id);
                self.0.changed.notify_all();
                return Err(error);
            }
            let first = state.queue.front().unwrap();
            let selected = if first.since.elapsed() >= Duration::from_millis(250) {
                first.id
            } else {
                state
                    .queue
                    .iter()
                    .find(|w| Some(&w.owner) != state.last.as_ref())
                    .unwrap_or(first)
                    .id
            };
            if state.running < self.0.limit && selected == id {
                let position = state.queue.iter().position(|w| w.id == id).unwrap();
                let waiter = state.queue.remove(position).unwrap();
                state.last = Some(waiter.owner);
                state.running += 1;
                self.0.changed.notify_all();
                return Ok(Permit(self.0.clone()));
            }
            state = self
                .0
                .changed
                .wait_timeout(state, Duration::from_millis(5))
                .map_err(|_| "Execution scheduler unavailable")?
                .0;
        }
    }
}
