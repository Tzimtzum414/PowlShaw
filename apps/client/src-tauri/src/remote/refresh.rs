//! Foreground checks, HTTP fallback and retries share one worker per account.
//! Socket replacement must not invalidate a download or sync in that account.
use super::*;
use std::sync::{Weak, atomic::AtomicU64};

const POLL_INTERVAL: Duration = Duration::from_secs(300);

pub(super) struct Queue {
    backgrounded: bool,
    poll_interval: Duration,
    running: bool,
    repeat: bool,
    checked: Option<Instant>,
    due: Option<Instant>,
    failures: u8,
    worker: Option<std::thread::Thread>,
}
impl Default for Queue {
    fn default() -> Self {
        let mut queue = Self {
            backgrounded: false,
            poll_interval: Duration::ZERO,
            running: false,
            repeat: false,
            checked: None,
            due: None,
            failures: 0,
            worker: None,
        };
        queue.set_poll_hint(POLL_INTERVAL.as_secs());
        queue
    }
}

impl Queue {
    pub(super) fn set_poll_hint(&mut self, seconds: u64) {
        let interval = Duration::from_secs(seconds.clamp(60, 600));
        // Keep the original check as the anchor. A hint must never move a
        // failure retry, which uses a separate backoff.
        if self.failures == 0
            && let Some(due) = self.due
        {
            self.due = Some(due - self.poll_interval + interval);
            if let Some(worker) = &self.worker {
                worker.unpark();
            }
        }
        self.poll_interval = interval;
    }

    fn set_foreground(&mut self, active: bool) -> bool {
        let backgrounded = !active;
        if self.backgrounded == backgrounded {
            return false;
        }
        self.backgrounded = backgrounded;
        if active {
            return self.start(true);
        }
        self.due = None;
        self.repeat = false;
        // Keep the worker registered until it exits under the account lock.
        // A quick resume must not spawn a second worker during an HTTP read.
        if let Some(worker) = &self.worker {
            worker.unpark();
        }
        false
    }

    fn start(&mut self, force: bool) -> bool {
        if self.backgrounded {
            return false;
        }
        if self.running {
            self.repeat |= force;
            return false;
        }
        if !force
            && self
                .checked
                .is_some_and(|last| last.elapsed() < Duration::from_secs(5))
        {
            return false;
        }
        self.running = true;
        true
    }
    fn finish(&mut self, completed: bool) -> bool {
        if completed {
            self.checked = Some(Instant::now());
            self.failures = 0;
        }
        self.running = std::mem::take(&mut self.repeat);
        self.running
    }

    fn retry(&mut self) {
        if self.backgrounded {
            return;
        }
        let seconds = (5u64 << self.failures).min(120);
        self.failures = (self.failures + 1).min(5);
        self.due = Some(Instant::now() + Duration::from_secs(seconds));
    }

    fn poll(&mut self, checked: Instant) {
        if self.backgrounded {
            return;
        }
        // A long-lived socket that just disconnected needs a check now.
        // A rejected handshake must not cause a tight reconnect loop.
        let due = checked + self.poll_interval;
        self.due = Some(self.due.map_or(due, |prior| prior.min(due)));
    }

    fn next(&mut self, cooldown: Option<Instant>) -> Option<Duration> {
        if self.backgrounded {
            self.running = false;
            return None;
        }
        if !self.running {
            let due = self.due?;
            let wait = cooldown
                .unwrap_or(due)
                .max(due)
                .saturating_duration_since(Instant::now());
            if !wait.is_zero() {
                return Some(wait);
            }
            self.running = true;
        }
        // This read covers every request made before dequeue. Only requests
        // arriving after we release the account lock need a follow-up read.
        self.repeat = false;
        self.due = None;
        Some(Duration::ZERO)
    }

    // Called with the account lock held, including publication of the thread
    // handle. A concurrent open or socket failure can only wake this worker.
    pub(super) fn wake(&mut self, app: &AppHandle, access: &SharedAccess) {
        if self.backgrounded {
            return;
        }
        if let Some(worker) = &self.worker {
            worker.unpark();
        } else {
            let app = app.clone();
            let access = access.clone();
            self.worker = Some(
                std::thread::spawn(move || run(app, access))
                    .thread()
                    .clone(),
            );
        }
    }

    pub(super) fn stop(&mut self) {
        self.due = None;
        if let Some(worker) = self.worker.take() {
            worker.unpark();
        }
    }
}

pub(crate) fn set_foreground(app: &AppHandle, access: &SharedAccess, active: bool) {
    let mut gate = access.lock().unwrap();
    if !gate.closed && gate.refresh.set_foreground(active) {
        gate.refresh.wake(app, access);
    }
}

pub(crate) fn refresh_later(app: &AppHandle, access: &SharedAccess, force: bool) {
    let mut gate = access.lock().unwrap();
    if !gate.closed && gate.refresh.start(force) {
        gate.refresh.wake(app, access);
    }
}

fn run(app: AppHandle, access: SharedAccess) {
    loop {
        let (wait, foreground) = {
            let mut gate = access.lock().unwrap();
            if gate.closed {
                return;
            }
            let foreground = gate.refresh.running;
            let cooldown = gate.status_retry_at;
            let Some(wait) = gate.refresh.next(cooldown) else {
                gate.refresh.worker = None;
                return;
            };
            (wait, foreground)
        };
        if !wait.is_zero() {
            std::thread::park_timeout(wait);
            continue;
        }
        let result = app
            .state::<State>()
            .active(&access, |c| c.worker(true))
            .and_then(|mut worker| worker.refresh_subscription(&app, foreground));
        let mut gate = access.lock().unwrap();
        if gate.closed {
            return;
        }
        if result.is_err() && gate.scope.is_some() {
            gate.refresh.retry();
        }
        gate.refresh.finish(result.is_ok());
    }
}

impl ReadingAccess {
    pub(super) fn retire_sockets(&mut self) -> HashMap<u64, std::net::TcpStream> {
        self.socket_epoch.fetch_add(1, SeqCst);
        std::mem::take(&mut self.sockets)
    }

    pub(super) fn finish_reconcile(
        &mut self,
        session: &AtomicU64,
        generation: u64,
        ids: &BookIds,
        missing_grant: bool,
    ) -> Result<HashMap<u64, std::net::TcpStream>> {
        ensure!(
            !self.closed && session.load(SeqCst) == generation,
            "session changed"
        );
        ensure!(
            self.downloads.keys().all(|key| ids.contains_key(key)),
            "download started during refresh"
        );
        // One uncovered batch needs HTTP even if other sockets are healthy.
        // An empty shelf, like a fully covered one, needs no timer.
        self.refresh.due = None;
        if missing_grant {
            self.refresh.poll(Instant::now());
        }
        Ok(self.retire_sockets())
    }

    pub(super) fn poll_after(&mut self, app: &AppHandle, access: &SharedAccess, checked: Instant) {
        if !self.closed {
            self.refresh.poll(checked);
            self.refresh.wake(app, access);
        }
    }
}

pub(super) struct Handle {
    gate: Weak<std::sync::Mutex<ReadingAccess>>,
    active: Arc<AtomicU64>,
    epoch: u64,
    id: u64,
}
impl Handle {
    pub fn start(session: &SharedAccess, active: &Arc<AtomicU64>, epoch: u64) -> Result<Arc<Self>> {
        let mut gate = session.lock().unwrap();
        ensure!(
            !gate.closed && active.load(SeqCst) == epoch,
            "session changed"
        );
        gate.next_socket = gate.next_socket.wrapping_add(1);
        Ok(Arc::new(Self {
            gate: Arc::downgrade(session),
            active: active.clone(),
            epoch,
            id: gate.next_socket,
        }))
    }
    pub fn track(&self, tcp: &std::net::TcpStream) -> Result<()> {
        let gate = self.gate.upgrade().context("session changed")?;
        let mut gate = gate.lock().unwrap();
        ensure!(
            !gate.closed && self.active.load(SeqCst) == self.epoch,
            "session changed"
        );
        gate.sockets.insert(self.id, tcp.try_clone()?);
        Ok(())
    }
}
impl Drop for Handle {
    fn drop(&mut self) {
        if let Some(gate) = self.gate.upgrade()
            && let Ok(mut access) = gate.lock()
        {
            access.sockets.remove(&self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_coverage_disarms_the_poll_timer() -> Result<()> {
        let mut gate = ReadingAccess::default();
        let session = AtomicU64::new(1);
        let ids = BookIds::from([("book".into(), ("book".into(), None))]);
        shutdown_sockets(gate.finish_reconcile(&session, 1, &ids, true)?);
        assert!(gate.refresh.due.is_some());
        shutdown_sockets(gate.finish_reconcile(&session, 1, &ids, false)?);
        assert!(gate.refresh.due.is_none());
        Ok(())
    }

    #[test]
    fn fallback_coalesces_failures_and_honors_cooldown() {
        let mut queue = Queue::default();
        let now = Instant::now();
        queue.poll(now);
        queue.poll(now + Duration::from_secs(1));
        assert_eq!(queue.due, Some(now + POLL_INTERVAL));
        let cooldown = now + POLL_INTERVAL + Duration::from_secs(120);
        assert!(queue.next(Some(cooldown)).unwrap() > POLL_INTERVAL);
        assert!(queue.start(true));
        assert_eq!(queue.next(None), Some(Duration::ZERO));
        queue.retry();
        let first = queue.due;
        for _ in 0..10 {
            queue.retry();
        }
        assert!(queue.due > first);
        assert!(queue.due.unwrap() <= Instant::now() + Duration::from_secs(120));
        queue.finish(true);
        assert_eq!(queue.failures, 0);
        queue.stop();
        assert_eq!(queue.next(None), None);
    }

    #[test]
    fn fallback_defaults_to_five_minutes_and_bounds_hints() {
        let mut queue = Queue::default();
        let now = Instant::now();
        queue.poll(now);
        assert_eq!(queue.due, Some(now + Duration::from_secs(300)));
        for (hint, seconds) in [(0, 60), (60, 60), (127, 127), (600, 600), (u64::MAX, 600)] {
            queue.set_poll_hint(hint);
            assert_eq!(queue.due, Some(now + Duration::from_secs(seconds)));
        }
        queue.retry();
        let retry = queue.due;
        queue.set_poll_hint(90);
        assert_eq!(queue.due, retry);
    }

    #[test]
    fn background_disarms_poll_and_resume_forces_one_d94_check() {
        let mut queue = Queue::default();
        queue.finish(true);
        queue.poll(Instant::now());
        assert!(!queue.set_foreground(false));
        assert!(queue.due.is_none());
        queue.poll(Instant::now());
        queue.retry();
        assert!(!queue.start(true));
        assert_eq!(queue.next(None), None);
        assert!(queue.due.is_none());
        assert!(queue.set_foreground(true));
        assert!(!queue.set_foreground(true));
        assert_eq!(queue.next(None), Some(Duration::ZERO));
        assert!(!queue.finish(true));
        assert_eq!(queue.next(None), None);
    }

    #[test]
    fn resume_before_worker_picks_up_request() {
        let mut queue = Queue::default();
        assert!(queue.start(false));
        queue.set_foreground(false);
        queue.set_foreground(true);
        assert_eq!(queue.next(None), Some(Duration::ZERO));
        assert!(!queue.finish(true));
        assert_eq!(queue.next(None), None);
    }

    #[test]
    fn resume_during_a_read_reuses_the_worker() {
        let mut queue = Queue::default();
        assert!(queue.start(false));
        assert_eq!(queue.next(None), Some(Duration::ZERO));
        assert!(!queue.set_foreground(false));
        assert!(!queue.set_foreground(true));
        assert!(queue.finish(true));
        assert_eq!(queue.next(None), Some(Duration::ZERO));
        assert!(!queue.finish(true));
    }

    #[test]
    fn opening_many_chapters_coalesces_status_without_losing_a_restore() {
        let mut q = Queue::default();
        assert!(q.start(false));
        for _ in 0..100 {
            assert!(!q.start(false));
        }
        assert!(!q.start(true));
        assert!(!q.start(true));
        assert!(q.finish(true));
        assert!(!q.finish(true));
        assert!(!q.start(false));
        assert!(q.start(true));
    }

    #[test]
    fn retiring_wakes_read_and_refuses_a_late_handshake() -> Result<()> {
        let session = SharedAccess::default();
        let active = session.lock().unwrap().socket_epoch.clone();
        let handle = Handle::start(&session, &active, 0)?;
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        let mut stream = std::net::TcpStream::connect(listener.local_addr()?)?;
        let (_peer, _) = listener.accept()?;
        stream.set_read_timeout(Some(Duration::from_secs(3)))?;
        handle.track(&stream)?;
        let late = Handle::start(&session, &active, 0)?;
        let start = Instant::now();
        std::thread::scope(|scope| -> Result<()> {
            let waiter = scope.spawn(|| stream.read(&mut [0; 1]));
            let mut gate = session.lock().unwrap();
            gate.refresh.set_foreground(false);
            assert_eq!(gate.refresh.next(None), None);
            assert!(gate.refresh.set_foreground(true));
            assert_eq!(active.load(SeqCst), 0);
            assert_eq!(gate.sockets.len(), 1);
            shutdown_sockets(gate.retire_sockets());
            assert!(gate.sockets.is_empty());
            drop(gate);
            assert_eq!(waiter.join().unwrap()?, 0);
            Ok(())
        })?;
        assert!(late.track(&stream).is_err());
        assert!(start.elapsed() < Duration::from_secs(2));
        let new = Handle::start(&session, &active, 1)?;
        new.track(&stream)?;
        drop(new);
        assert!(session.lock().unwrap().sockets.is_empty());
        Ok(())
    }
}
