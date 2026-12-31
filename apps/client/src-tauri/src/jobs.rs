//! Native workers keep a Job handle. IPC owns the registry and optional Tauri emitter.
#![allow(dead_code)] // IPC wiring is owned by the shell.
use anyhow::Result;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

pub fn ensure_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS maintenance_jobs(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, phase TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,
        error_code TEXT, result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;",
    )?;
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSnapshot {
    pub job_id: String,
    pub state: String,
    pub phase: String,
    pub completed: u64,
    pub total: u64,
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
}
struct Entry {
    snapshot: JobSnapshot,
    finished: Option<Instant>,
    cancel: Arc<AtomicBool>,
    committed: Arc<AtomicBool>,
    stream: Option<(String, u64)>,
}
#[derive(Default)]
pub struct JobRegistry {
    entries: Mutex<HashMap<String, Entry>>,
}
pub static JOBS: LazyLock<JobRegistry> = LazyLock::new(JobRegistry::default);

#[derive(Clone)]
pub struct Job {
    pub id: String,
    pub cancel: Arc<AtomicBool>,
    committed: Arc<AtomicBool>,
    app: Option<AppHandle>,
    registry: &'static JobRegistry,
}
impl JobRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        entries.retain(|_, e| {
            e.finished
                .is_none_or(|t| t.elapsed() < Duration::from_secs(1800))
        });
        entries
    }
    pub fn start(
        &'static self,
        app: Option<AppHandle>,
        phase: &str,
        total: u64,
        stream: Option<(String, u64)>,
    ) -> Result<Job> {
        let mut entries = self.lock();
        if let Some((key, generation)) = &stream {
            anyhow::ensure!(
                !entries.values().any(|e| e
                    .stream
                    .as_ref()
                    .is_some_and(|(k, g)| k == key && g > generation)),
                "stale_generation"
            );
            for e in entries.values().filter(|e| {
                e.finished.is_none()
                    && e.stream
                        .as_ref()
                        .is_some_and(|(k, g)| k == key && g < generation)
            }) {
                e.cancel.store(true, Ordering::Release);
            }
        }
        let job = Job {
            id: uuid::Uuid::new_v4().to_string(),
            cancel: Arc::default(),
            committed: Arc::default(),
            app,
            registry: self,
        };
        let snapshot = JobSnapshot {
            job_id: job.id.clone(),
            state: "running".into(),
            phase: phase.into(),
            completed: 0,
            total,
            error_code: None,
            result: None,
        };
        entries.insert(
            job.id.clone(),
            Entry {
                snapshot: snapshot.clone(),
                cancel: job.cancel.clone(),
                committed: job.committed.clone(),
                finished: None,
                stream,
            },
        );
        drop(entries);
        job.emit(snapshot);
        Ok(job)
    }
    pub fn job_get_status(&self, id: &str) -> Option<JobSnapshot> {
        self.lock().get(id).map(|e| e.snapshot.clone())
    }
    pub fn status_snapshot(&self, app: &AppHandle, id: &str) -> Result<Value> {
        use tauri::Manager;
        let locked = app
            .state::<crate::State>()
            .privacy
            .lock()
            .map(|mut a| a.locked())
            .unwrap_or(true);
        match self.job_get_status(id) {
            Some(mut snap) => {
                if locked {
                    snap.result = None;
                }
                Ok(serde_json::to_value(snap)?)
            }
            None => Ok(Value::Null),
        }
    }
    pub fn job_cancel(&self, id: &str) -> bool {
        self.lock().get(id).is_some_and(|e| {
            if e.finished.is_some() || e.committed.load(Ordering::Acquire) {
                return false;
            }
            e.cancel.store(true, Ordering::Release);
            true
        })
    }
}
impl Job {
    fn emit(&self, mut s: JobSnapshot) {
        if let Some(app) = &self.app {
            use tauri::Manager;
            let locked = app
                .state::<crate::State>()
                .privacy
                .lock()
                .map(|mut a| a.locked())
                .unwrap_or(true);
            if locked {
                s.result = None;
            }
            let _ = app.emit("ps-job-progress", s);
        }
    }
    pub fn mark_committed(&self) {
        self.committed.store(true, Ordering::Release);
    }
    pub fn cancelled(&self) -> bool {
        !self.committed.load(Ordering::Acquire) && self.cancel.load(Ordering::Acquire)
    }
    fn change(&self, f: impl FnOnce(&mut Entry)) {
        let mut entries = self.registry.lock();
        let Some(e) = entries.get_mut(&self.id) else {
            return;
        };
        if e.finished.is_some() {
            return;
        }
        f(e);
        let s = e.snapshot.clone();
        drop(entries);
        self.emit(s);
    }
    pub fn progress(&self, phase: &str, completed: u64, total: u64) {
        self.change(|e| {
            e.snapshot.phase = phase.into();
            e.snapshot.completed = completed;
            e.snapshot.total = total;
        });
    }
    pub fn finish(&self, outcome: Result<Value, &str>) {
        self.change(|e| {
            e.finished = Some(Instant::now());
            let s = &mut e.snapshot;
            s.state = if self.cancelled() {
                "cancelled"
            } else {
                match outcome {
                    Ok(v) => {
                        s.result = Some(v);
                        "done"
                    }
                    Err(code) => {
                        s.error_code =
                            Some(crate::safe_api_code(code).unwrap_or_else(|| "job_failed".into()));
                        "failed"
                    }
                }
            }
            .into();
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn schema_and_terminal_snapshots_are_stable() -> Result<()> {
        let db = Connection::open_in_memory()?;
        ensure_schema(&db)?;
        ensure_schema(&db)?;
        let job = JOBS.start(None, "prepare", 5, None)?;
        job.progress("copy", 2, 5);
        job.finish(Err("network_error:do not expose this"));
        job.progress("later", 4, 5);
        let snapshot = serde_json::to_value(JOBS.job_get_status(&job.id).unwrap())?;
        assert_eq!(snapshot["state"], "failed");
        assert_eq!(snapshot["completed"], 2);
        assert_eq!(snapshot["phase"], "copy");
        assert_eq!(snapshot["errorCode"], "network_error");
        assert_eq!(snapshot["jobId"], job.id);
        assert!(snapshot.get("result").is_none());
        Ok(())
    }
    #[test]
    fn generations_cancel_and_keep_final_status() -> Result<()> {
        let key = uuid::Uuid::new_v4().to_string();
        let start = |n| JOBS.start(None, "visible", 2, Some((key.clone(), n)));
        let old = start(1)?;
        let new = start(2)?;
        assert!(old.cancelled() && start(1).is_err());
        old.finish(Ok(Value::Null));
        assert_eq!(JOBS.job_get_status(&old.id).unwrap().state, "cancelled");
        assert!(!JOBS.job_cancel(&old.id));
        new.progress("visible", 2, 2);
        new.finish(Ok(Value::Bool(true)));
        new.finish(Err("late"));
        assert_eq!(
            JOBS.job_get_status(&new.id).unwrap().result,
            Some(Value::Bool(true))
        );
        JOBS.lock().get_mut(&old.id).unwrap().finished =
            Some(Instant::now() - Duration::from_secs(1801));
        assert!(JOBS.job_get_status(&old.id).is_none());
        Ok(())
    }
}
