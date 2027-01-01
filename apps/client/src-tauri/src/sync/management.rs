use super::attempts;
use crate::commands::{get, id, now, set};
use anyhow::{Context, Result, ensure};
use ps_sync_byos::{
    Cloud, Journal, NetworkConfig, ProxyMode, SyncCancelled, SyncControl, SyncPhase,
    SyncProgressUpdate,
    originals::{self, ChunkTransferParams},
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use std::{
    collections::HashSet,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

struct Job {
    attempt: Option<String>,
    id: String,
    control: SyncControl,
    phase: SyncPhase,
    snapshot: V,
    queued: bool,
    committing: bool,
    partial: bool,
    requested: bool,
    sealed: bool,
    sink: Arc<ProgressSink>,
}
static JOBS: Mutex<std::collections::VecDeque<Job>> = Mutex::new(std::collections::VecDeque::new());
static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn touch(v: &mut V) {
    v["seq"] = json!(SEQUENCE.fetch_add(1, Ordering::Relaxed));
    v["lastProgressAt"] = json!(super::now_ms());
}

fn snapshot(job: &Job, update: &SyncProgressUpdate) -> V {
    let mut v = json!(update);
    v["jobId"] = json!(job.id);
    v["seq"] = json!(SEQUENCE.fetch_add(1, Ordering::Relaxed));
    v["cancellable"] =
        json!(!job.committing && !is_terminal(update.phase) && !job.control.is_cancelled());
    v["lastProgressAt"] = json!(super::now_ms());
    v["queued"] = json!(job.queued);
    if matches!(update.phase, SyncPhase::Failed | SyncPhase::Partial) {
        v["errorSummary"] = json!(update.message);
    }
    v
}

const HISTORY_KEY: &str = "byos_sync_history";
const AUDIT_KEY: &str = "byos_last_audit";
const HISTORY_LIMIT: usize = 30;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

// Serialize a job's outgoing packets, including phase edges and the final
// packet. Never hold JOBS while calling the WebView.
struct ProgressSink {
    throttle: Mutex<ProgressThrottle>,
    emit: Box<dyn Fn(&V) + Send + Sync>,
}

type TerminalEmitter = Box<dyn FnOnce(V) + Send>;
pub struct ActiveSyncGuard {
    id: String,
    control: SyncControl,
    terminal: Option<TerminalEmitter>,
}

impl ActiveSyncGuard {
    pub fn enqueue(name: &str, args: &V, app: &AppHandle) -> Option<Self> {
        if !matches!(
            name,
            "byos_trigger_sync"
                | "byos_sync_book"
                | "byos_audit_cloud"
                | "byos_prune_orphans"
                | "byos_delete_cloud_book"
        ) && !(name == "byos_batch_update_books" && args["action"] == "delete_cloud")
        {
            return None;
        }
        let sender = app.clone();
        let (mut job, control) = begin_sync_with_emitter(move |v| {
            let _ = sender.emit_to("main", "ps-byos-sync-progress", v);
        });
        let sender = app.clone();
        job.terminal = Some(Box::new(move |event| {
            let _ = sender.emit_to("main", "ps-byos-sync-progress", event);
        }));
        let mut update = sync_progress(SyncPhase::Preparing, "正在准备同步");
        update.book_id = args["bookId"].as_str().map(str::to_owned);
        control.emit(update);
        Some(job)
    }
    pub(crate) fn run_queued(
        self,
        state: &crate::State,
        name: &str,
        args: &V,
        task: impl FnOnce() -> Result<V>,
    ) -> Result<V> {
        // Record the job before parsing book IDs or the trigger argument.
        // Invalid arguments use the command's fixed category, never user text.
        let trigger = match name {
            "byos_sync_book" => "book",
            "byos_delete_cloud_book" | "byos_batch_update_books" => "delete",
            "byos_audit_cloud" => "audit",
            "byos_prune_orphans" => "prune",
            "byos_trigger_sync" => super::job_trigger(name, args)
                .ok()
                .flatten()
                .unwrap_or("manual"),
            _ => anyhow::bail!("missing job trigger"),
        };
        let attempt = state.local(|c| {
            attempts::record_start(
                &c.personal,
                &super::attempt_account_early(c),
                "unknown",
                trigger,
            )
        })?;
        if let Some(job) = recover_lock(&JOBS).iter_mut().find(|job| job.id == self.id) {
            job.attempt = Some(attempt.clone());
        }
        let result = self.run(task);
        if let Err(error) = &result {
            // Queue and execution-lock cancellations occur before sync::execute.
            // The conditional UPDATE cannot overwrite a more specific terminal phase.
            let failure = classify_failure(error, "", "unknown", "preparing");
            // Keep the original error even if the partition has since been
            // locked or closed. Crash recovery retires any remaining row.
            let _ = state.local(|c| {
                attempts::finalize_attempt(
                    &c.personal,
                    &attempt,
                    attempts::AttemptUpdate::failure(&failure),
                )
            });
        }
        result
    }

    pub fn run(mut self, task: impl FnOnce() -> Result<V>) -> Result<V> {
        let result = ps_sync_byos::with_active_control(&self.control, || {
            loop {
                self.control.check_cancelled()?;
                if recover_lock(&JOBS).front().is_some_and(|j| j.id == self.id) {
                    break;
                }
                ps_sync_byos::sleep_cancellable(Duration::from_millis(40), Some(&self.control))?;
            }
            task()
        });
        let result = self.seal(result);
        self.finish(&result);
        result
    }
    fn seal(&self, result: Result<V>) -> Result<V> {
        let mut jobs = recover_lock(&JOBS);
        let Some(job) = jobs.iter_mut().find(|j| j.id == self.id) else {
            return result;
        };
        job.sealed = true;
        // Completed delete receipts carry per-item outcomes which must not be
        // discarded. The app lock always takes precedence over a stop.
        if job.requested
            && !job.committing
            && !result.as_ref().is_ok_and(|v| v["results"].is_array())
            && !result
                .as_ref()
                .is_err_and(|e| e.is::<crate::privacy::Locked>())
        {
            return Err(SyncCancelled.into());
        }
        result
    }
    fn finish(&mut self, result: &Result<V>) {
        let Some(emit) = self.terminal.take() else {
            return;
        };
        let Some(sink) = sink_for(&self.control) else {
            return;
        };
        let _order = recover_lock(&sink.throttle);
        let mut jobs = recover_lock(&JOBS);
        let Some(job) = jobs.iter_mut().find(|j| j.id == self.id) else {
            return;
        };
        job.sealed = true;
        let cancelled = result
            .as_ref()
            .is_err_and(|e| e.chain().any(|cause| cause.is::<SyncCancelled>()))
            || (job.requested && result.is_ok());
        let (phase, message) = match result {
            Ok(v) if v["deletionOutcome"] == "partial" => (
                SyncPhase::Partial,
                "部分项目未完成，请检查同步记录和逐书结果".into(),
            ),
            Ok(v) if v["deletionOutcome"] == "success" => {
                (SyncPhase::Completed, "任务已完成".into())
            }
            Ok(v) if v["deletionOutcome"] == "error" => {
                (SyncPhase::Failed, "删除未完成，请检查逐书结果".into())
            }
            _ if cancelled => (SyncPhase::Cancelled, "已取消同步".into()),
            Err(e) => (SyncPhase::Failed, sanitize_error_summary(e)),
            Ok(v)
                if v["results"]
                    .as_array()
                    .is_some_and(|r| !r.is_empty() && r.iter().all(|b| b["state"] == "failed")) =>
            {
                (
                    SyncPhase::Failed,
                    v["results"][0]["errorSummary"]
                        .as_str()
                        .unwrap_or("删除失败")
                        .to_owned(),
                )
            }
            Ok(v)
                if job.partial
                    || v["results"]
                        .as_array()
                        .is_some_and(|r| r.iter().any(|b| b["state"] != "confirmed")) =>
            {
                (
                    SyncPhase::Partial,
                    "部分项目未完成，请检查同步记录和逐书结果".into(),
                )
            }
            _ => (SyncPhase::Completed, "任务已完成".into()),
        };
        job.phase = phase;
        job.queued = false;
        let mut event = job.snapshot.clone();
        event["phase"] = json!(phase);
        event["message"] = json!(message);
        if !matches!(phase, SyncPhase::Completed) {
            event["errorSummary"] = json!(message);
        }
        touch(&mut event);
        event["cancellable"] = json!(false);
        event["queued"] = json!(false);
        job.snapshot = event.clone();
        drop(jobs);
        emit(event);
    }
}
impl Drop for ActiveSyncGuard {
    fn drop(&mut self) {
        if self.terminal.is_some() {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                self.finish(&Err(anyhow::anyhow!("任务意外中止")));
            }));
        }
        recover_lock(&JOBS).retain(|j| j.id != self.id);
    }
}

#[derive(Default)]
struct ProgressThrottle {
    last_phase: Option<SyncPhase>,
    last_emit: Option<Instant>,
}

fn recover_lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn current_sync_state() -> Result<V> {
    let jobs = recover_lock(&JOBS);
    let Some(job) = jobs.front() else {
        return Ok(json!({"syncing":false,"progress":null}));
    };
    let mut state = job.snapshot.clone();
    state["syncing"] = json!(!is_terminal(job.phase));
    state["progress"] = job.snapshot.clone();
    state["queue"] = json!(jobs.iter().skip(1).map(|j| &j.snapshot).collect::<Vec<_>>());
    Ok(state)
}

pub fn active_control() -> Option<SyncControl> {
    ps_sync_byos::current_active_control()
        .or_else(|| recover_lock(&JOBS).front().map(|j| j.control.clone()))
}
fn sink_for(control: &SyncControl) -> Option<Arc<ProgressSink>> {
    recover_lock(&JOBS)
        .iter()
        .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))
        .map(|job| job.sink.clone())
}

fn progress_edge(partial: Option<bool>) -> Result<()> {
    let Some(control) = ps_sync_byos::current_active_control() else {
        return Ok(());
    };
    let Some(sink) = sink_for(&control) else {
        return control.check_cancelled();
    };
    let mut throttle = recover_lock(&sink.throttle);
    let mut jobs = recover_lock(&JOBS);
    control.check_cancelled()?;
    let Some(job) = jobs
        .iter_mut()
        .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))
    else {
        return Ok(());
    };
    if job.sealed || is_terminal(job.phase) {
        return Ok(());
    }
    if let Some(partial) = partial {
        job.partial |= partial;
        if job.committing {
            return Ok(());
        }
        job.committing = true;
        job.snapshot["cancellable"] = json!(false);
    } else {
        if !job.queued {
            return Ok(());
        }
        job.queued = false;
        job.snapshot["queued"] = json!(false);
    }
    touch(&mut job.snapshot);
    throttle.last_phase = Some(job.phase);
    throttle.last_emit = Some(Instant::now());
    let event = job.snapshot.clone();
    drop(jobs);
    (sink.emit)(&event);
    Ok(())
}

pub(super) fn queued_attempt() -> Option<String> {
    let control = active_control()?;
    recover_lock(&JOBS)
        .iter()
        .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))?
        .attempt
        .clone()
}

pub fn started() -> Result<()> {
    progress_edge(None)
}
pub(super) fn seal_deletion() {
    if let Some(control) = active_control()
        && let Some(job) = recover_lock(&JOBS)
            .iter_mut()
            .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))
    {
        job.sealed = true;
    }
}
pub(super) fn mark_deletion_partial() {
    if let Some(control) = ps_sync_byos::current_active_control()
        && let Some(job) = recover_lock(&JOBS)
            .iter_mut()
            .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))
    {
        // A warning is not a commit edge. Cancellation must remain available.
        job.partial = true;
    }
}

pub fn committing(partial: bool) -> Result<()> {
    progress_edge(Some(partial))
}

/// Lock in the single terminal failure state before recording the attempt
/// and history. An accepted stop wins over a concurrent transport error
/// (except the app lock), and later cancel requests see `already_finished`.
pub(super) fn seal_terminal_failure(error: anyhow::Error) -> (bool, anyhow::Error) {
    let locked = error.is::<crate::privacy::Locked>();
    if let Some(control) = ps_sync_byos::current_active_control()
        && let Some(job) = recover_lock(&JOBS)
            .iter_mut()
            .find(|j| Arc::ptr_eq(&j.control.cancel, &control.cancel))
    {
        job.sealed = true;
        if !locked && !job.committing && (job.requested || error.is::<SyncCancelled>()) {
            return (true, SyncCancelled.into());
        }
        return (error.is::<SyncCancelled>(), error);
    }
    let cancelled = error.is::<SyncCancelled>();
    (cancelled, error)
}

pub(super) fn sync_progress(phase: SyncPhase, message: &str) -> SyncProgressUpdate {
    SyncProgressUpdate {
        phase,
        book_id: None,
        book_title: None,
        completed_items: 0,
        total_items: 0,
        completed_bytes: 0,
        total_bytes: 0,
        bytes_per_sec: 0,
        message: message.into(),
    }
}

fn is_terminal(phase: SyncPhase) -> bool {
    matches!(
        phase,
        SyncPhase::Completed | SyncPhase::Cancelled | SyncPhase::Failed | SyncPhase::Partial
    )
}

fn should_emit(throttle: &mut ProgressThrottle, update: &SyncProgressUpdate) -> bool {
    let phase_changed = throttle.last_phase != Some(update.phase);
    let terminal = is_terminal(update.phase);
    let interval_elapsed = throttle
        .last_emit
        .is_none_or(|last_emit| last_emit.elapsed() >= PROGRESS_INTERVAL);
    let emit = phase_changed || terminal || interval_elapsed;
    if emit {
        throttle.last_phase = Some(update.phase);
        throttle.last_emit = Some(Instant::now());
    }
    emit
}

fn begin_sync_with_emitter(
    emit: impl Fn(&V) + Send + Sync + 'static,
) -> (ActiveSyncGuard, SyncControl) {
    let job_id = id();
    let key = job_id.clone();
    let sink = Arc::new(ProgressSink {
        throttle: Mutex::default(),
        emit: Box::new(emit),
    });
    let sender = sink.clone();
    let control = SyncControl {
        cancel: Arc::new(AtomicBool::new(false)),
        progress: Some(Arc::new(move |update| {
            let mut throttle = recover_lock(&sender.throttle);
            let mut jobs = recover_lock(&JOBS);
            let Some(job) = jobs.iter_mut().find(|j| j.id == key) else {
                return;
            };
            if job.sealed || is_terminal(job.phase) || is_terminal(update.phase) {
                return;
            }
            job.phase = update.phase;
            job.snapshot = snapshot(job, &update);
            if should_emit(&mut throttle, &update) {
                let event = job.snapshot.clone();
                drop(jobs);
                (sender.emit)(&event);
            }
        })),
    };
    let mut job = Job {
        attempt: None,
        id: job_id.clone(),
        control: control.clone(),
        phase: SyncPhase::Preparing,
        snapshot: V::Null,
        queued: true,
        committing: false,
        partial: false,
        requested: false,
        sealed: false,
        sink,
    };
    job.snapshot = snapshot(&job, &sync_progress(SyncPhase::Preparing, "正在准备同步"));
    recover_lock(&JOBS).push_back(job);
    (
        ActiveSyncGuard {
            id: job_id,
            control: control.clone(),
            terminal: None,
        },
        control,
    )
}
pub fn cancel_job(id: Option<&str>) -> Result<V> {
    let mut jobs = recover_lock(&JOBS);
    let state = match jobs.iter_mut().find(|j| id.is_none_or(|id| j.id == id)) {
        None => "already_finished",
        Some(j) if j.sealed || is_terminal(j.phase) => "already_finished",
        Some(j) if j.committing => "committing",
        Some(j) => {
            j.requested = true;
            j.control.cancel.store(true, Ordering::Release);
            j.snapshot["cancellable"] = json!(false);
            touch(&mut j.snapshot);
            if j.queued {
                "queued_cancelled"
            } else {
                "accepted"
            }
        }
    };
    Ok(json!({"cancelled":matches!(state,"accepted"|"queued_cancelled"),"state":state}))
}
#[cfg(test)]
fn cancel_active() -> Result<V> {
    cancel_job(None)
}

const NETWORK_PREFS_KEY: &str = "byos_network_prefs";

fn parse_network_prefs(prefs: &V) -> Result<(NetworkConfig, V)> {
    let mode = prefs["proxyMode"].as_str().context("代理模式无效")?;
    let proxy_mode = match mode {
        "system" => ProxyMode::System,
        "direct" => ProxyMode::Direct,
        "custom" => ProxyMode::Custom,
        _ => anyhow::bail!("代理模式无效"),
    };
    let weak_network_mode = prefs["weakNetworkMode"]
        .as_bool()
        .context("弱网模式必须为布尔值")?;
    let proxy_url = if mode == "custom" {
        let url = prefs["proxyUrl"]
            .as_str()
            .map(str::trim)
            .filter(|url| !url.is_empty())
            .context("请填写代理地址")?;
        ps_sync_byos::validate_proxy_url(url)
            .map_err(|_| anyhow::anyhow!("请输入有效的 HTTP、HTTPS、SOCKS5 或 SOCKS5h 代理地址"))?;
        Some(url.to_owned())
    } else {
        None
    };
    let mut normalized = json!({
        "proxyMode": mode,
        "proxyUrl": proxy_url,
        "weakNetworkMode": weak_network_mode,
    });
    normalized["mobileDataOriginals"] = json!(match prefs.get("mobileDataOriginals") {
        None => false,
        Some(v) => v.as_bool().context("移动数据开关无效")?,
    });
    for key in ["api", "updater"] {
        let mode_key = format!("{key}ProxyMode");
        let url_key = format!("{key}ProxyUrl");
        let default_mode = if key == "api" { "auto" } else { "inherit" };
        let mode = prefs[&mode_key].as_str().unwrap_or(default_mode);
        let valid = if key == "api" {
            matches!(mode, "auto" | "inherit" | "system" | "direct" | "custom")
        } else {
            matches!(mode, "inherit" | "system" | "direct" | "custom")
        };
        ensure!(valid, "代理模式无效");
        normalized[mode_key] = json!(mode);
        normalized[&url_key] = if mode == "custom" {
            json!(ps_sync_byos::validate_proxy_url(
                prefs[&url_key].as_str().context("代理地址")?
            )?)
        } else {
            V::Null
        };
    }
    Ok((
        NetworkConfig {
            proxy_mode,
            proxy_url,
            weak_network_mode,
        },
        normalized,
    ))
}

fn stored_network_prefs(p: &ps_db::Partition) -> Result<(NetworkConfig, V)> {
    let stored =
        p.db.query_row(
            "SELECT value FROM client_settings WHERE key=?",
            [NETWORK_PREFS_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if let Some(raw) = stored
        && let Ok(value) = serde_json::from_str(&raw)
        && let Ok(prefs) = parse_network_prefs(&value)
    {
        return Ok(prefs);
    }
    parse_network_prefs(&json!({
        "proxyMode": "system",
        "proxyUrl": null,
        "weakNetworkMode": false,
        "apiProxyMode": "auto",
        "updaterProxyMode": "inherit"
    }))
}

pub fn get_network_prefs(p: &ps_db::Partition) -> Result<V> {
    stored_network_prefs(p).map(|(_, value)| value)
}

pub fn save_network_prefs(p: &ps_db::Partition, prefs: &V) -> Result<V> {
    let (config, normalized) = parse_network_prefs(prefs)?;
    let tx = p.db.unchecked_transaction()?;
    set(p, NETWORK_PREFS_KEY, &normalized)?;
    let previous = ps_sync_byos::default_network_config();
    ps_sync_byos::set_default_network_config(config)?;
    if let Err(error) = tx.commit() {
        let _ = ps_sync_byos::set_default_network_config(previous);
        return Err(error.into());
    }
    apply_routes(&normalized)?;
    Ok(normalized)
}

pub fn load_and_apply_network_prefs(p: &ps_db::Partition) {
    if let Ok((cfg, normalized)) = stored_network_prefs(p) {
        let _ = ps_sync_byos::set_default_network_config(cfg);
        let _ = apply_routes(&normalized);
    }
}

static UPDATER: Mutex<Option<NetworkConfig>> = Mutex::new(None);
pub fn network_changed(p: &ps_db::Partition, a: &V) -> Result<V> {
    let raw_type = a["networkType"].as_str().unwrap_or("unknown");
    let metered = a["metered"].as_bool().unwrap_or_else(|| {
        if cfg!(any(target_os = "android", target_os = "ios")) {
            !matches!(raw_type, "wifi" | "ethernet")
        } else {
            raw_type == "cellular"
        }
    });
    let has_native_proxy_fields = a.get("httpProxy").is_some()
        || a.get("httpsProxy").is_some()
        || a.get("socksProxy").is_some()
        || a.get("vpnActive").is_some()
        || a.get("source").is_some();
    if has_native_proxy_fields {
        let bypass_list = a["bypassList"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        ps_sync_byos::set_runtime_network_snapshot(ps_sync_byos::SystemNetworkSnapshot {
            network_type: raw_type.to_owned(),
            metered,
            vpn_active: a["vpnActive"].as_bool().unwrap_or(false),
            http_proxy: a["httpProxy"].as_str().map(str::to_owned),
            https_proxy: a["httpsProxy"].as_str().map(str::to_owned),
            socks_proxy: a["socksProxy"].as_str().map(str::to_owned),
            pac_url: a["pacUrl"].as_str().map(str::to_owned),
            bypass_list,
            source: a["source"].as_str().unwrap_or("runtime").to_owned(),
        });
    }
    load_and_apply_network_prefs(p);
    let snapshot = ps_sync_byos::current_system_network_snapshot();
    Ok(json!({ "rebuilt": true, "systemNetwork": snapshot }))
}
pub(super) fn automatic_sync(a: &V) -> bool {
    a["automatic"] == true
        || matches!(
            a["trigger"].as_str(),
            Some("auto_launch" | "auto_debounced")
        )
}

pub fn allow_originals(p: &ps_db::Partition, a: &V) -> Result<bool> {
    if !automatic_sync(a) {
        return Ok(true);
    }
    let snapshot = ps_sync_byos::current_system_network_snapshot();
    Ok(automatic_originals(
        &snapshot,
        a["networkType"].as_str(),
        get_network_prefs(p)?["mobileDataOriginals"] == true,
    ))
}

pub(super) fn automatic_originals(
    snapshot: &ps_sync_byos::SystemNetworkSnapshot,
    hint: Option<&str>,
    consent: bool,
) -> bool {
    if snapshot.network_type == "offline" || hint == Some("offline") {
        return false;
    }
    if consent {
        return true;
    }
    if snapshot.metered
        || snapshot.vpn_active
        || snapshot.network_type == "cellular"
        || hint == Some("cellular")
    {
        return false;
    }
    // Desktop proxy detection supplies a synthetic "ethernet" even when
    // no interface was observed. Never infer an unmetered link from a proxy.
    if matches!(
        snapshot.source.as_str(),
        "none" | "env" | "wininet" | "macos" | "linux_gsettings" | "linux_kde"
    ) {
        return !cfg!(mobile) && matches!(hint, Some("wifi" | "ethernet"));
    }
    matches!(snapshot.network_type.as_str(), "wifi" | "ethernet")
}
pub fn updater_config() -> NetworkConfig {
    recover_lock(&UPDATER).clone().unwrap_or_default()
}
pub fn detect_local_proxies() -> Result<V> {
    let proxies = ps_sync_byos::detect_local_proxies();
    let system_network = ps_sync_byos::current_system_network_snapshot();
    let resolved = ps_sync_byos::effective_system_proxy(&system_network);
    Ok(json!({
        "proxies": proxies,
        "systemNetwork": system_network,
        "effectiveSystemProxy": resolved.map(|r| r.url),
    }))
}
fn apply_routes(prefs: &V) -> Result<()> {
    let cloud_cfg = ps_sync_byos::default_network_config();
    let snapshot = ps_sync_byos::current_system_network_snapshot();
    let resolved_system = ps_sync_byos::effective_system_proxy(&snapshot);
    let config = |key: &str| {
        let mode = &prefs[format!("{key}ProxyMode")];
        let url = &prefs[format!("{key}ProxyUrl")];
        let mut cfg = cloud_cfg.clone();
        cfg.proxy_mode = match mode.as_str() {
            Some("custom") => {
                cfg.proxy_url = url.as_str().map(str::to_owned);
                ProxyMode::Custom
            }
            Some("direct") => {
                cfg.proxy_url = None;
                ProxyMode::Direct
            }
            Some("system") => {
                cfg.proxy_url = None;
                ProxyMode::System
            }
            _ => return cfg,
        };
        cfg
    };
    *recover_lock(&UPDATER) = Some(config("updater"));
    let api_mode = prefs["apiProxyMode"].as_str().unwrap_or("auto");
    let (mode_arg, fallback_proxy, fallback_no_proxy) = match api_mode {
        "auto" => {
            // Smart split-routing: direct-first for powlshaw.com, falling back on
            // pre-send connect/DNS failure to the user's cloud proxy or OS system proxy.
            let (fb_url, fb_no) = match (&cloud_cfg.proxy_mode, &cloud_cfg.proxy_url) {
                (ProxyMode::Custom, Some(u)) => (Some(u.clone()), None),
                _ => match &resolved_system {
                    Some(r) => (Some(r.url.clone()), r.no_proxy.clone()),
                    None => (None, None),
                },
            };
            (Some("auto".into()), fb_url, fb_no)
        }
        "direct" => (Some("direct".into()), None, None),
        "custom" => (prefs["apiProxyUrl"].as_str().map(str::to_owned), None, None),
        "system" => (
            None,
            resolved_system.as_ref().map(|r| r.url.clone()),
            resolved_system.as_ref().and_then(|r| r.no_proxy.clone()),
        ),
        _ => {
            // "inherit" follows the cloud drive route.
            match cloud_cfg.proxy_mode {
                ProxyMode::Direct => (Some("direct".into()), None, None),
                ProxyMode::Custom => (cloud_cfg.proxy_url.clone(), None, None),
                ProxyMode::System => (
                    None,
                    resolved_system.as_ref().map(|r| r.url.clone()),
                    resolved_system.as_ref().and_then(|r| r.no_proxy.clone()),
                ),
            }
        }
    };
    ps_api_client::configure_network_with_fallback(
        mode_arg,
        fallback_proxy,
        fallback_no_proxy,
        cloud_cfg.weak_network_mode,
    )
}
fn classify_segment_result(
    res: Result<(reqwest::blocking::Response, Option<&'static str>)>,
    start: Instant,
    relay: bool,
    anonymous: bool,
) -> V {
    let route_used = res.as_ref().ok().and_then(|(_, route)| *route);
    let status = res.as_ref().ok().map(|(r, _)| r.status().as_u16());
    let error = res.err();
    let detail = error
        .as_ref()
        .map(|e| {
            e.chain()
                .map(|e| e.to_string())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
        })
        .unwrap_or_default();
    let code = match status {
        Some(400) if relay => "ok",
        Some(200..=299) => "ok",
        Some(401) => "unauthorized",
        Some(403) => "forbidden",
        Some(407) => "proxy_auth",
        Some(429) => "rate_limited",
        Some(503) if relay => "not_configured",
        Some(_) => "http_error",
        _ if detail.contains("407") => "proxy_auth",
        _ if detail.contains("proxy") || detail.contains("socks") => "proxy_error",
        _ if detail.contains("reset") || detail.contains("10054") => "connection_reset",
        _ if detail.contains("unreachable")
            || detail.contains("offline")
            || detail.contains("10051") =>
        {
            "offline"
        }
        _ => error
            .as_ref()
            .and_then(ps_api_client::network_error_code)
            .unwrap_or("network_error"),
    };
    json!({
        "ok": code == "ok" || (anonymous && status == Some(401)),
        "status": status,
        "errorCode": code,
        "latencyMs": start.elapsed().as_millis(),
        "routeUsed": route_used,
    })
}
fn endpoint_reachable(segment: &V) -> bool {
    // A challenge is an HTTP response from the service. A proxy challenge
    // only proves that we got as far as the proxy.
    matches!(segment["status"].as_u64(), Some(100..=599)) && segment["status"] != 407
}

fn auth_state(cloud: &V, anonymous: bool) -> &'static str {
    if anonymous {
        return "unconfigured";
    }
    match cloud["status"].as_u64() {
        Some(200..=299) => "authorized",
        Some(401) => "expired",
        Some(403) => "forbidden",
        _ => "unknown",
    }
}

fn check_capability(report: &mut V, field: &str, phase: &str, test: impl FnOnce() -> Result<()>) {
    let result = test();
    report[field] = json!(result.is_ok());
    if let Err(error) = result {
        let provider = report["provider"].as_str().unwrap_or("unknown");
        let failure = classify_failure(&error, "", provider, phase);
        match failure["httpStatus"].as_u64() {
            Some(401) => report["authState"] = json!("expired"),
            Some(403) => report["authState"] = json!("forbidden"),
            _ => {}
        }
        report["capabilityErrors"][field] = failure;
    }
}

fn disposable_write(remote: &impl Cloud) -> Result<()> {
    let nonce = attempts::next_attempt_id();
    let key = format!("vault/diagnostics/{nonce}");
    // Never remove a pre-existing object, even on an unexpected collision.
    match remote.get(&key) {
        Err(error) if error.is::<ps_sync_byos::CloudObjectMissing>() => {}
        Err(error) => return Err(error),
        Ok(_) => anyhow::bail!("diagnostic object conflict"),
    }
    if let Err(error) = remote.put_new(&key, nonce.as_bytes()) {
        // A lost acknowledgement can leave our probe behind. Only clean up
        // after proving ownership, and keep the original provider failure.
        if remote.get(&key).is_ok_and(|data| data == nonce.as_bytes()) {
            let _ = remote.delete(&key);
        }
        return Err(error);
    }
    let read = remote.get(&key);
    let cleanup = remote.delete(&key);
    ensure!(read? == nonce.as_bytes(), "diagnostic read mismatch");
    cleanup
}

fn probe_journal(remote: &impl Cloud) -> Result<()> {
    let keys = remote.list("vault/journals/")?;
    if let Some(key) = keys.iter().find(|key| {
        key.starts_with("vault/journals/")
            && key.ends_with(".ndjson")
            && ps_sync_byos::safe_cloud_path(key)
    }) {
        remote.get(key)?;
    }
    Ok(())
}

// GoogleDriveRemote::list calls ensure_root_folder, which creates a folder
// on a fresh account. Use GET only and the same marked-root precedence here.
fn drive_lookup(
    client: &reqwest::blocking::Client,
    access: &str,
    query: &str,
    root: bool,
) -> Result<Option<String>> {
    let request = client
        .get("https://www.googleapis.com/drive/v3/files")
        .bearer_auth(access)
        .timeout(ps_sync_byos::probe_timeout())
        .query(&[
            ("spaces", "drive"),
            ("q", query),
            ("pageSize", if root { "100" } else { "1" }),
            (
                "fields",
                "incompleteSearch,nextPageToken,files(id,appProperties)",
            ),
        ]);
    let response = request.send().map_err(reqwest::Error::without_url)?;
    let page: V =
        serde_json::from_slice(&ps_sync_byos::read_cloud_response(response, 256 * 1024)?)?;
    ensure!(page["incompleteSearch"] != true, "incomplete Drive search");
    let files = page["files"].as_array().context("invalid Drive listing")?;
    let mut marked = None;
    let mut fallback = None;
    let mut ambiguous = false;
    for file in files {
        let id = file["id"]
            .as_str()
            .filter(|s| {
                (1..=256).contains(&s.len())
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            })
            .context("invalid Drive id")?
            .to_owned();
        if !root {
            return Ok(Some(id));
        }
        match file["appProperties"]["powlshawRoot"].as_str() {
            Some("v3") => ensure!(marked.replace(id).is_none(), "ambiguous root"),
            None => ambiguous |= fallback.replace(id).is_some(),
            _ => {}
        }
    }
    ensure!(page["nextPageToken"].is_null(), "incomplete Drive search");
    ensure!(marked.is_some() || !ambiguous, "ambiguous root");
    Ok(marked.or(fallback))
}

fn probe_drive_journal(client: &reqwest::blocking::Client, access: &str, root: &str) -> Result<()> {
    let query =
        format!("'{root}' in parents and trashed=false and name contains 'vault/journals/'");
    if let Some(id) = drive_lookup(client, access, &query, false)? {
        let response = client
            .get(format!("https://www.googleapis.com/drive/v3/files/{id}"))
            .query(&[("alt", "media")])
            .bearer_auth(access)
            .timeout(ps_sync_byos::probe_timeout())
            .send()
            .map_err(reqwest::Error::without_url)?;
        ps_sync_byos::read_cloud_response(response, ps_sync_byos::MAX_SEGMENT)?;
    }
    Ok(())
}

fn probe_capabilities(
    report: &mut V,
    client: &reqwest::blocking::Client,
    access: &str,
    check_write: bool,
) {
    if report["provider"] == "gdrive" {
        let mut root = None;
        check_capability(report, "vaultAccess", "root", || {
            root = drive_lookup(
                client,
                access,
                "name='PowlShaw' and mimeType='application/vnd.google-apps.folder' and trashed=false",
                true,
            )?;
            ensure!(root.is_some(), "missing root");
            Ok(())
        });
        if let Some(root) = root {
            check_capability(report, "journalReadable", "journal", || {
                probe_drive_journal(client, access, &root)
            });
            if check_write && report["authState"] == "authorized" {
                check_capability(report, "writeCapability", "write", || {
                    disposable_write(&ps_sync_byos::GoogleDriveRemote::new(
                        access.to_owned(),
                        None,
                    )?)
                });
            }
        }
    } else {
        let mut remote = None;
        check_capability(report, "vaultAccess", "root", || {
            let drive = ps_sync_byos::OneDriveRemote::new(access.to_owned(), None)?;
            drive.root()?;
            remote = Some(drive);
            Ok(())
        });
        if let Some(remote) = remote {
            check_capability(report, "journalReadable", "journal", || {
                probe_journal(&remote)
            });
            if check_write && report["authState"] == "authorized" {
                check_capability(report, "writeCapability", "write", || {
                    disposable_write(&remote)
                });
            }
        }
    }
}

pub fn diagnose(c: &crate::commands::Client, provider: &str) -> Result<V> {
    diagnose_with_options(c, provider, false)
}

/// A null capability means it was not tested, distinct from a failed probe.
pub fn diagnose_with_options(
    c: &crate::commands::Client,
    provider: &str,
    check_write: bool,
) -> Result<V> {
    let endpoint = match provider {
        "onedrive" => "https://graph.microsoft.com/v1.0/me/drive?select=quota",
        "gdrive" => "https://www.googleapis.com/drive/v3/about?fields=storageQuota",
        _ => anyhow::bail!("provider"),
    };
    let timeout = ps_sync_byos::probe_timeout();
    let snapshot = ps_sync_byos::current_system_network_snapshot();
    let effective_proxy = ps_sync_byos::effective_system_proxy(&snapshot).map(|r| r.url);
    let api = c.api()?;
    let relay_req = api
        .request("GET", &format!("/api/mobile/byos/{provider}/start"))?
        .timeout(timeout);
    let client = ps_sync_byos::apply_network_config(
        reqwest::blocking::Client::builder().redirect(reqwest::redirect::Policy::none()),
        &ps_sync_byos::default_network_config(),
    )?
    .build()?;
    let mut direct = client.get(endpoint).timeout(timeout);
    let config = super::stored_config(&c.vault).ok();
    let access = config
        .as_ref()
        .filter(|cfg| cfg["provider"] == provider)
        .and_then(|cfg| super::nonempty(cfg, "accessToken"))
        .map(|s| s.to_owned());
    let anonymous = access.is_none();
    if let Some(value) = &access {
        direct = direct.bearer_auth(value);
    }
    let mode = ps_sync_byos::default_network_config().proxy_mode;
    let pac_notice = snapshot.pac_route_hint(mode);
    let cloud_route = match mode {
        ProxyMode::Direct => "direct",
        ProxyMode::Custom => "proxy",
        ProxyMode::System => {
            if effective_proxy.is_some() {
                "proxy"
            } else if snapshot.vpn_active {
                "vpn"
            } else {
                "direct"
            }
        }
    };
    std::thread::scope(|scope| {
        let handle = scope.spawn(|| {
            let start = Instant::now();
            let res = api
                .send_with_auto_fallback(relay_req, true)
                .map(|(resp, route)| (resp, Some(route)));
            classify_segment_result(res, start, true, false)
        });
        let cloud_start = Instant::now();
        let cloud_res = direct
            .send()
            .map(|r| (r, Some(cloud_route)))
            .map_err(|e| anyhow::Error::from(e.without_url()));
        let cloud = classify_segment_result(cloud_res, cloud_start, false, anonymous);
        let relay = handle.join().map_err(|_| anyhow::anyhow!("relay probe"))?;
        let mut report = json!({
            "provider": provider,
            "systemNetwork": snapshot,
            "pacNotice": pac_notice,
            "effectiveSystemProxy": effective_proxy,
            "relay": relay,
            "cloud": cloud,
            "relayReachable": endpoint_reachable(&relay),
            "cloudReachable": endpoint_reachable(&cloud),
            "authState": auth_state(&cloud, anonymous),
            "vaultAccess": null,
            "journalReadable": null,
            "writeCapability": null,
            "capabilityErrors": {},
        });
        if report["authState"] == "authorized"
            && let Some(value) = access.as_deref()
        {
            probe_capabilities(&mut report, &client, value, check_write);
        }
        Ok(report)
    })
}

pub const DEFAULT_AUTO_SYNC_MODE: &str = "smart";
pub const DEFAULT_SYNC_CONCURRENCY: u8 = 3;

pub fn validate_auto_sync_mode(raw: &str) -> Result<&'static str> {
    match raw {
        "off" => Ok("off"),
        "launch" => Ok("launch"),
        "smart" => Ok("smart"),
        _ => anyhow::bail!("invalid auto sync mode"),
    }
}

pub fn clamp_concurrency(n: u64) -> u8 {
    n.clamp(1, 4) as u8
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHistoryEntry {
    pub id: String,
    pub started_at: String,
    pub finished_at: String,
    pub duration_ms: u64,
    pub trigger: String,
    pub outcome: String,
    pub uploaded_books: usize,
    pub downloaded_books: usize,
    pub bytes_transferred: u64,
    pub conflicts_count: usize,
    pub omitted_count: usize,
    pub error_summary: Option<String>,
}

// Keep the wire vocabulary closed. Never serialize an error chain, endpoint,
// provider message, destination identifier or local filesystem path.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum FailureKind {
    Cancelled,
    Interrupted,
    CloudObjectMissing,
    DatabaseBusy,
    DatabaseSchema,
    DatabaseError,
    JournalGap,
    JournalCollision,
    JournalInvalid,
    ExtensionListingIncomplete,
    InvalidTranslationKeyEnvelope,
    OperationTooLarge,
    TypographyInvalid,
    OriginalManifestInvalid,
    OriginalIntegrity,
    RootAmbiguous,
    RootMissing,
    ScopeInsufficient,
    AuthExpired,
    RefreshUnavailable,
    QuotaExceeded,
    ProxyError,
    TlsError,
    DnsError,
    Unauthorized,
    Forbidden,
    RateLimited,
    Timeout,
    ConnectionReset,
    Offline,
    NetworkError,
    Conflict,
    ServiceUnavailable,
    Unknown,
}

impl FailureKind {
    fn details(self) -> (bool, &'static str, &'static str) {
        match self {
            Self::Cancelled => (false, "none", "已取消同步"),
            Self::Interrupted => (true, "retry", "上次同步意外中断，请重试"),
            Self::CloudObjectMissing => (false, "check_vault", "云端文件缺失"),
            Self::DatabaseBusy => (true, "retry", "本地数据库忙，请稍后重试"),
            Self::DatabaseSchema => (false, "update_app", "本地数据库结构不兼容，请更新应用"),
            Self::DatabaseError => (false, "check_database", "本地数据库读写失败"),
            Self::JournalGap => (false, "check_vault", "云端同步日志不连续，请检查缺失的日志"),
            Self::JournalCollision => (false, "check_vault", "云端同步日志冲突，请检查日志版本"),
            Self::JournalInvalid => (false, "check_vault", "同步日志格式无效"),
            Self::ExtensionListingIncomplete => (
                true,
                "check_vault",
                "扩展目录未完整列出，请检查云盘目录后重试",
            ),
            Self::InvalidTranslationKeyEnvelope => (
                false,
                "check_vault",
                "翻译密钥同步文件无效，请检查云盘中的副本",
            ),
            Self::OperationTooLarge => (false, "reduce_size", "单条同步操作过大，请缩小内容后重试"),
            Self::TypographyInvalid => {
                (false, "check_settings", "阅读排版设置无效，请检查排版设置")
            }
            Self::OriginalManifestInvalid => (false, "check_vault", "云端原书清单无效"),
            Self::OriginalIntegrity => (false, "check_vault", "原书完整性校验失败"),
            Self::RootAmbiguous => (false, "check_vault", "发现多个同步文件夹，请确认同步目录"),
            Self::RootMissing => (false, "check_vault", "找不到云端同步文件夹"),
            Self::ScopeInsufficient => (false, "reauthorize", "云盘授权范围不足，请重新授权"),
            Self::AuthExpired => (false, "reauthorize", "云盘授权已过期，请重新授权"),
            Self::RefreshUnavailable => (false, "reauthorize", "无法刷新云盘授权，请重新授权"),
            Self::QuotaExceeded => (false, "free_space", "云盘空间不足，请清理空间后重试"),
            Self::ProxyError => (false, "check_proxy", "代理连接失败，请检查代理设置"),
            Self::TlsError => (false, "check_network", "安全连接失败，请检查代理或系统时间"),
            Self::DnsError => (true, "check_network", "无法解析云盘域名，请检查网络或代理"),
            Self::Unauthorized => (false, "reauthorize", "云端认证失败"),
            Self::Forbidden => (false, "check_permissions", "云端权限不足"),
            Self::RateLimited => (true, "retry", "云端请求过于频繁"),
            Self::Timeout => (true, "retry", "云端请求超时"),
            Self::ConnectionReset => (true, "retry", "云盘连接已重置"),
            Self::Offline => (true, "check_network", "网络已离线"),
            Self::NetworkError => (true, "retry", "网络连接失败"),
            Self::Conflict => (false, "resolve_conflict", "云端数据冲突"),
            Self::ServiceUnavailable => (true, "retry", "云端服务暂时不可用"),
            Self::Unknown => (false, "none", "同步失败"),
        }
    }

    fn json(self, provider: &str, phase: &str, status: Option<u16>) -> V {
        let (retryable, action, message) = self.details();
        let provider = match provider {
            "gdrive" | "onedrive" | "webdav" | "s3" => provider,
            _ => "unknown",
        };
        let phase = attempt_phase(phase);
        json!({
            "version": 1, "code": self, "phase": phase, "provider": provider,
            "retryable": retryable, "action": action, "httpStatus": status,
            "retryAfterSeconds": null, "attemptId": null, "message": message,
        })
    }
}

// The transport also emits errors such as "cloud HTTP 403 Forbidden".
// Require a status boundary rather than matching digits inside object names.
pub(super) fn http_status(error: &anyhow::Error) -> Option<u16> {
    error.chain().find_map(|cause| {
        if let Some(status) = cause
            .downcast_ref::<reqwest::Error>()
            .and_then(|e| e.status())
        {
            return Some(status.as_u16());
        }
        if let Some(probe) = cause.downcast_ref::<ps_sync_byos::ConnectionTestError>() {
            return probe.status;
        }
        let text = cause.to_string().to_ascii_lowercase();
        let mut previous = "";
        for word in text
            .split(|c: char| c.is_ascii_whitespace() || matches!(c, ':' | '=' | '(' | ')'))
            .filter(|s| !s.is_empty())
        {
            if matches!(
                previous,
                "" | "http" | "status" | "failed" | "code" | "http/1.1" | "http/2"
            ) && word.len() == 3
                && let Ok(n @ 400..=599) = word.parse::<u16>()
            {
                return Some(n);
            }
            previous = word;
        }
        None
    })
}

#[derive(Debug)]
pub(super) struct ClassifiedFailure(pub(super) FailureKind, Option<u16>, Option<u32>);
impl std::fmt::Display for ClassifiedFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0.details().2)
    }
}
impl std::error::Error for ClassifiedFailure {}

pub(super) fn transport_failure(error: &anyhow::Error) -> Option<FailureKind> {
    use FailureKind::*;
    let kind = failure_kind(error, http_status(error));
    matches!(
        kind,
        Unauthorized
            | Forbidden
            | RateLimited
            | Timeout
            | ConnectionReset
            | Offline
            | NetworkError
            | ServiceUnavailable
            | ProxyError
            | TlsError
            | DnsError
            | AuthExpired
            | RefreshUnavailable
            | ScopeInsufficient
            | QuotaExceeded
            | CloudObjectMissing
            | Conflict
    )
    .then_some(kind)
}

pub(super) fn classified_error(kind: FailureKind, error: &anyhow::Error) -> anyhow::Error {
    anyhow::Error::new(ClassifiedFailure(
        kind,
        http_status(error),
        parse_retry_after_seconds(error),
    ))
}

pub(super) fn failure_kind(error: &anyhow::Error, status: Option<u16>) -> FailureKind {
    use FailureKind::*;
    if error.is::<SyncCancelled>() {
        return Cancelled;
    }
    if let Some(classified) = error.downcast_ref::<ClassifiedFailure>() {
        return classified.0;
    }
    if error.is::<ps_sync_byos::CloudObjectMissing>() {
        return FailureKind::CloudObjectMissing;
    }
    if let Some(rusqlite::Error::SqliteFailure(inner, _)) = error.downcast_ref::<rusqlite::Error>()
    {
        use rusqlite::ErrorCode;
        match inner.code {
            ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked => return DatabaseBusy,
            ErrorCode::SchemaChanged => return DatabaseSchema,
            _ => {}
        }
    }
    let detail = error
        .chain()
        .map(|e| e.to_string().to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    let has = |terms: &[&str]| terms.iter().any(|term| detail.contains(term));
    if has(&["sync cancelled", "sync canceled"])
        || matches!(detail.as_str(), "cancelled" | "canceled")
    {
        Cancelled
    } else if has(&[
        "database is locked",
        "database table is locked",
        "database is busy",
        "database busy",
        "database locked",
        "sqlite busy",
        "sqlite_busy",
        "sqlite_locked",
        "checkpoint busy",
    ]) {
        DatabaseBusy
    } else if has(&[
        "no such table",
        "no such column",
        "has no column",
        "database schema",
        "sqlite_schema",
        "schema mismatch",
        "schema changed",
        "sqlite schema",
        "schema version",
    ]) {
        DatabaseSchema
    } else if error.is::<rusqlite::Error>() || has(&["sqlite error", "database disk image"]) {
        DatabaseError
    } else if has(&["extension_listing_incomplete"]) {
        ExtensionListingIncomplete
    } else if has(&["invalid_translation_key_envelope"]) {
        InvalidTranslationKeyEnvelope
    } else if has(&["segment_invalid", "invalid generation marker"]) {
        JournalInvalid
    } else if has(&["journal gap", "journal_gap", "missing segment"]) {
        JournalGap
    } else if has(&[
        "operation collision",
        "journal collision",
        "segment collision",
        "immutable segment",
        "journal_collision",
    ]) {
        JournalCollision
    } else if has(&[
        "operation too large",
        "segment too large",
        "max_segment",
        "operation_too_large",
    ]) {
        OperationTooLarge
    } else if has(&["typography"]) {
        TypographyInvalid
    } else if has(&["original manifest", "original_manifest", "manifest.json"]) {
        OriginalManifestInvalid
    } else if has(&[
        "original digest",
        "original size",
        "original integrity",
        "original_integrity",
        "digest mismatch",
        "original chunk size",
        "invalid original identity",
        "original hash",
        "checksum mismatch",
    ]) {
        OriginalIntegrity
    } else if has(&[
        "ambiguous root",
        "root ambiguous",
        "root_ambiguous",
        "multiple powlshaw",
        "multiple unmarked powlshaw",
    ]) {
        RootAmbiguous
    } else if has(&[
        "missing root",
        "root missing",
        "root_missing",
        "root not found",
        "missing app folder",
    ]) {
        RootMissing
    } else if has(&[
        "insufficient scope",
        "insufficient_scope",
        "scope insufficient",
        "scope_insufficient",
        "insufficientpermissions",
        "insufficient authentication scopes",
    ]) {
        ScopeInsufficient
    } else if has(&[
        "refresh unavailable",
        "refresh_unavailable",
        "missing refresh",
        "no refresh",
        "refresh token unavailable",
        "refresh token missing",
        "refresh not available",
        "refresh credential missing",
    ]) {
        RefreshUnavailable
    } else if has(&[
        "auth expired",
        "auth_expired",
        "expired token",
        "token expired",
        "token has expired",
        "invalid_grant",
        "invalid_token",
        "authorization expired",
        "authentication expired",
    ]) {
        AuthExpired
    } else if status == Some(507)
        || has(&[
            "quota exceeded",
            "quota_exceeded",
            "quotaexceeded",
            "insufficient storage",
            "storage full",
        ])
    {
        QuotaExceeded
    } else if status == Some(407) || has(&["proxy", "socks"]) {
        ProxyError
    } else if has(&["tls", "ssl", "certificate", "unknownissuer"]) {
        TlsError
    } else if has(&["dns", "resolve", "enotfound"]) {
        DnsError
    } else if status == Some(429) || has(&["too many requests", "rate limit", "rate_limited"]) {
        // Google Drive also reports userRateLimitExceeded as HTTP 403.
        RateLimited
    } else if status == Some(401) || has(&["unauthorized", "auth_failed"]) {
        Unauthorized
    } else if status == Some(403) || has(&["forbidden"]) {
        Forbidden
    } else if status == Some(408) || has(&["timeout", "timed out"]) {
        Timeout
    } else if has(&["reset", "10054"]) {
        ConnectionReset
    } else if has(&["offline", "unreachable"]) {
        Offline
    } else if status == Some(409) || has(&["conflict"]) {
        Conflict
    } else if matches!(status, Some(500..=599)) || has(&["service unavailable"]) {
        ServiceUnavailable
    } else if has(&["network", "connection", "broken pipe"]) {
        NetworkError
    } else if has(&["sqlite"]) {
        DatabaseError
    } else if has(&["journal", "invalid parent", "ambiguous writer branch"]) {
        JournalInvalid
    } else {
        Unknown
    }
}

pub fn sanitize_error_summary(error: &anyhow::Error) -> String {
    let detail = error
        .chain()
        .map(|cause| cause.to_string().to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    let kind = failure_kind(error, http_status(error));
    if kind == FailureKind::Cancelled {
        "已取消同步".into()
    } else if kind == FailureKind::Interrupted {
        "上次同步意外中断，请重试".into()
    } else if kind == FailureKind::CloudObjectMissing {
        "云端文件缺失".into()
    } else if kind == FailureKind::DatabaseBusy {
        "本地数据库忙，请稍后重试".into()
    } else if kind == FailureKind::DatabaseSchema {
        "本地数据库结构不兼容，请更新应用".into()
    } else if kind == FailureKind::DatabaseError {
        "本地数据库读写失败".into()
    } else if kind == FailureKind::JournalGap {
        "云端同步日志不连续，请检查缺失的日志".into()
    } else if kind == FailureKind::JournalCollision {
        "云端同步日志冲突，请检查日志版本".into()
    } else if kind == FailureKind::JournalInvalid {
        "同步日志格式无效".into()
    } else if kind == FailureKind::ExtensionListingIncomplete {
        "扩展目录未完整列出，请检查云盘目录后重试".into()
    } else if kind == FailureKind::InvalidTranslationKeyEnvelope {
        "翻译密钥同步文件无效，请检查云盘中的副本".into()
    } else if kind == FailureKind::OperationTooLarge {
        "单条同步操作过大，请缩小内容后重试".into()
    } else if kind == FailureKind::TypographyInvalid {
        "阅读排版设置无效，请检查排版设置".into()
    } else if kind == FailureKind::OriginalManifestInvalid {
        "云端原书清单无效".into()
    } else if kind == FailureKind::OriginalIntegrity {
        "原书完整性校验失败".into()
    } else if kind == FailureKind::RootAmbiguous {
        "发现多个同步文件夹，请确认同步目录".into()
    } else if kind == FailureKind::RootMissing {
        "找不到云端同步文件夹".into()
    } else if kind == FailureKind::ScopeInsufficient {
        "云盘授权范围不足，请重新授权".into()
    } else if kind == FailureKind::AuthExpired {
        "云盘授权已过期，请重新授权".into()
    } else if kind == FailureKind::RefreshUnavailable {
        "无法刷新云盘授权，请重新授权".into()
    } else if kind == FailureKind::QuotaExceeded {
        "云盘空间不足，请清理空间后重试".into()
    } else if kind == FailureKind::ProxyError {
        "代理连接失败，请检查代理设置".into()
    } else if kind == FailureKind::TlsError {
        "安全连接失败，请检查代理或系统时间".into()
    } else if kind == FailureKind::DnsError {
        "无法解析云盘域名，请检查网络或代理".into()
    } else if detail.contains("401") || kind == FailureKind::Unauthorized {
        "云端认证失败".into()
    } else if kind == FailureKind::Forbidden {
        "云端权限不足".into()
    } else if kind == FailureKind::RateLimited {
        "云端请求过于频繁".into()
    } else if kind == FailureKind::Timeout {
        "云端请求超时".into()
    } else if kind == FailureKind::ConnectionReset {
        "云盘连接已重置".into()
    } else if kind == FailureKind::Offline {
        "网络已离线".into()
    } else if kind == FailureKind::NetworkError {
        "网络连接失败".into()
    } else if kind == FailureKind::Conflict {
        "云端数据冲突".into()
    } else if kind == FailureKind::ServiceUnavailable {
        "云端服务暂时不可用".into()
    } else {
        "同步失败".into()
    }
}

/// The destination scopes persistence only. Bind attemptId at the transfer boundary.
pub fn classify_failure(
    error: &anyhow::Error,
    _destination_id: &str,
    provider: &str,
    phase: &str,
) -> V {
    let status = error
        .downcast_ref::<ClassifiedFailure>()
        .and_then(|c| c.1)
        .or_else(|| http_status(error));
    let kind = match (phase, status) {
        ("root" | "vault", Some(404 | 410)) if !error.is::<SyncCancelled>() => {
            FailureKind::RootMissing
        }
        _ => failure_kind(error, status),
    };
    let mut failure = kind.json(provider, phase, status);
    if matches!(
        kind,
        FailureKind::RateLimited | FailureKind::ServiceUnavailable
    ) {
        failure["retryAfterSeconds"] = json!(parse_retry_after_seconds(error));
    }
    failure
}

pub(super) fn parse_retry_after_seconds(error: &anyhow::Error) -> Option<u32> {
    if let Some(classified) = error.downcast_ref::<ClassifiedFailure>() {
        return classified.2;
    }
    if let Some(seconds) = ps_sync_byos::ByosFailure::retry_after_seconds(error) {
        return Some(seconds.min(86400) as u32);
    }
    for cause in error.chain() {
        let text = cause.to_string().to_ascii_lowercase();
        for separator in ["retry-after:", "retry-after=", "retry-after "] {
            let Some((_, rest)) = text.split_once(separator) else {
                continue;
            };
            let value = rest.trim().trim_end_matches('.');
            let token = value
                .split(|c: char| {
                    c.is_whitespace() || matches!(c, ',' | ';' | ')' | '(' | ']' | '}')
                })
                .next()
                .unwrap_or("");
            if let Ok(seconds) = token.trim_end_matches('s').parse::<u32>()
                && seconds <= 86400
            {
                return Some(seconds);
            }
            let normalized = value
                .strip_suffix(" gmt")
                .map(|prefix| format!("{prefix} +0000"))
                .unwrap_or_else(|| value.to_owned());
            if let Ok(date) = time::OffsetDateTime::parse(
                &normalized,
                &time::format_description::well_known::Rfc2822,
            ) {
                let now = time::OffsetDateTime::now_utc().unix_timestamp();
                return Some((date.unix_timestamp() - now).clamp(0, 86400) as u32);
            }
        }
    }
    None
}

pub(super) fn current_phase() -> String {
    let Some(control) = ps_sync_byos::current_active_control() else {
        return "metadata".into();
    };
    recover_lock(&JOBS)
        .iter()
        .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))
        .and_then(|job| json!(job.phase).as_str().map(str::to_owned))
        .unwrap_or_else(|| "metadata".into())
}

pub(super) fn attempt_phase(phase: &str) -> &str {
    match phase {
        "preparing" | "credentials" | "auth" | "refresh" | "root" | "vault" | "journal"
        | "metadataUpload" | "metadataDownload" | "originalsUpload" | "originalsDownload"
        | "metadata_upload" | "metadata_download" | "originals_upload" | "originals_download"
        | "database" | "metadata" | "originals" | "deletion" | "deletions" | "reconcile"
        | "auditing" | "pruning" | "diagnose" | "write" | "upload" | "download" | "completed"
        | "cancelled" | "failed" | "partial" => phase,
        _ => "unknown",
    }
}

pub(super) fn attempt_code(code: &str) -> &str {
    if serde_json::from_value::<FailureKind>(json!(code)).is_ok() {
        code
    } else {
        "unknown"
    }
}

/// Select the stable opaque provider/account key, never an address or root
/// path. Call on account switch too, before rendering history.
pub fn select_history_account(p: &ps_db::Partition, account: &str) -> Result<()> {
    ensure!(
        !account.is_empty() && account.len() <= 256,
        "invalid account scope"
    );
    set(p, "byos_history_destination", &json!(account))
}

/// Begin before credentials or open_target. Keep this id for legacy metrics too.
pub fn begin_attempt(
    p: &ps_db::Partition,
    account: &str,
    provider: &str,
    trigger: &str,
) -> Result<String> {
    let tx = p.db.unchecked_transaction()?;
    select_history_account(p, account)?;
    let id = attempts::record_start(p, account, provider, trigger)?;
    tx.commit()?;
    Ok(id)
}

/// Begin an attempt as early as the job identity is known, before any vault
/// credential read. An unknown account is adopted once root discovery binds it.
pub fn begin_attempt_early(
    p: &ps_db::Partition,
    account: &str,
    provider: &str,
    trigger: &str,
) -> Result<String> {
    if account == "unconfigured" {
        attempts::record_start(p, account, provider, trigger)
    } else {
        begin_attempt(p, account, provider, trigger)
    }
}

/// Wrap credential lookup, open_target and root binding separately. Success
/// keeps the same row running. Preserve the original typed error on DB failure.
pub fn finish_open<T>(
    p: &ps_db::Partition,
    id: &str,
    provider: &str,
    phase: &str,
    result: Result<T>,
) -> Result<T> {
    let Err(mut error) = result else {
        return result;
    };
    if let Some(control) = ps_sync_byos::current_active_control()
        && let Some(job) = recover_lock(&JOBS)
            .iter_mut()
            .find(|j| Arc::ptr_eq(&j.control.cancel, &control.cancel))
    {
        job.sealed = true;
        if job.requested && !job.committing && !error.is::<crate::privacy::Locked>() {
            error = SyncCancelled.into();
        }
    }
    let failure = classify_failure(&error, "", provider, phase);
    attempts::finalize_result(
        p,
        id,
        attempts::AttemptUpdate::failure(&failure),
        Err(error),
    )
}

/// Use the verified account+root key shared with journal_delivered and deletions.
/// Only this exact key establishes ownership of old destination-scoped rows.
pub fn bind_attempt_root(
    p: &ps_db::Partition,
    id: &str,
    account: &str,
    destination: &str,
) -> Result<()> {
    ensure!(
        !destination.is_empty() && destination.len() <= 256,
        "invalid root scope"
    );
    let tx = p.db.unchecked_transaction()?;
    let owner_key = format!("byos_history_owner:{destination}");
    let owner = get(p, &owner_key, V::Null)?;
    ensure!(owner.is_null() || owner == account, "invalid root scope");
    attempts::bind_root(p, id, account, destination)?;
    let previous = get(p, &format!("byos_history_root:{account}"), V::Null)?;
    if previous.as_str().is_some_and(|prior| prior != destination) {
        crate::commands::translation_keys::revoke_root(p, account)?;
    }
    set(p, "byos_history_destination", &json!(account))?;
    set(p, &owner_key, &json!(account))?;
    set(
        p,
        &format!("byos_history_root:{account}"),
        &json!(destination),
    )?;
    if destination != account {
        let old = format!("{HISTORY_KEY}:{destination}");
        let key = format!("{HISTORY_KEY}:{account}");
        let prior = history_entries(p, &old)?;
        if !prior.is_empty() {
            let mut entries = history_entries(p, &key)?;
            entries.extend(prior);
            entries.sort_by(|a, b| b.started_at.cmp(&a.started_at));
            let mut ids = HashSet::new();
            entries.retain(|entry| ids.insert(entry.id.clone()));
            entries.truncate(HISTORY_LIMIT);
            set(p, &key, &json!(entries))?;
            tx.execute("DELETE FROM client_settings WHERE key=?1", [&old])?;
        }
        let old = format!("{AUDIT_KEY}:{destination}");
        let key = format!("{AUDIT_KEY}:{account}");
        if history_value(p, &old)?.is_object() {
            if !history_value(p, &key)?.is_object() {
                set(p, &key, &history_value(p, &old)?)?;
            }
            tx.execute("DELETE FROM client_settings WHERE key=?1", [&old])?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn history_destination(p: &ps_db::Partition) -> Result<String> {
    let target = get(p, "byos_history_destination", V::Null)?;
    Ok(target
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("unconfigured")
        .to_owned())
}

fn target_key(p: &ps_db::Partition, key: &str) -> Result<String> {
    Ok(format!("{key}:{}", history_destination(p)?))
}
pub fn clear_history(p: &ps_db::Partition, a: &V) -> Result<V> {
    let tx = p.db.unchecked_transaction()?;
    let destination = history_destination(p)?;
    if a["clearHistory"] != false && tx.table_exists(None, "byos_sync_attempts")? {
        attempts::ensure_schema(&tx)?;
        tx.execute(
            "DELETE FROM byos_sync_attempts
             WHERE coalesce(account_id,destination_id)=?1 AND outcome<>'running'",
            [&destination],
        )?;
    }
    for (key, clear) in [
        (HISTORY_KEY, a["clearHistory"] != false),
        (AUDIT_KEY, a["clearAudit"] == true),
    ] {
        if clear {
            tx.execute(
                "DELETE FROM client_settings WHERE key=?",
                [format!("{key}:{destination}")],
            )?;
        }
    }
    tx.commit()?;
    list_history(p)
}
#[cfg(test)]
pub fn append_history(p: &ps_db::Partition, entry: SyncHistoryEntry) -> Result<()> {
    append_history_for_account(p, &history_destination(p)?, entry)
}

pub fn append_history_for_account(
    p: &ps_db::Partition,
    account: &str,
    mut entry: SyncHistoryEntry,
) -> Result<()> {
    // Failure history is written before the worker returns to ActiveSyncGuard.
    // Decide the race against cancel here, before any SQLite wait.
    if matches!(entry.outcome.as_str(), "error" | "failed" | "cancelled")
        && let Some(control) = ps_sync_byos::current_active_control()
        && let Some(job) = recover_lock(&JOBS)
            .iter_mut()
            .find(|job| Arc::ptr_eq(&job.control.cancel, &control.cancel))
    {
        job.sealed = true;
        if job.requested {
            entry.outcome = "cancelled".into();
            entry.error_summary = Some("已取消同步".into());
        }
    }
    entry.error_summary = entry.error_summary.as_deref().map(|code| {
        if entry.outcome == "cancelled" {
            "cancelled".to_owned()
        } else {
            attempt_code(code).to_owned()
        }
    });
    let tx = p.db.unchecked_transaction()?;
    let key = format!("{HISTORY_KEY}:{account}");
    let mut entries = history_entries(p, &key)?;
    if entries.iter().any(|existing| existing.id == entry.id) {
        return Ok(());
    }
    entries.insert(0, entry);
    entries.truncate(HISTORY_LIMIT);
    tx.execute(
        "INSERT OR REPLACE INTO client_settings(key,value) VALUES(?,?)",
        params![key, serde_json::to_string(&entries)?],
    )?;
    tx.commit()?;
    Ok(())
}

// Legacy client_settings values are untrusted. Ignore malformed JSON and
// invalid individual entries, but keep propagating actual database failures.
fn history_value(p: &ps_db::Partition, key: &str) -> Result<V> {
    let bytes =
        p.db.query_row(
            "SELECT CAST(value AS BLOB) FROM client_settings WHERE key=?",
            [key],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?;
    Ok(bytes
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or(V::Null))
}

fn history_entries(p: &ps_db::Partition, key: &str) -> Result<Vec<SyncHistoryEntry>> {
    let V::Array(entries) = history_value(p, key)? else {
        return Ok(Vec::new());
    };
    Ok(entries
        .into_iter()
        .filter_map(|entry| serde_json::from_value::<SyncHistoryEntry>(entry).ok())
        .map(|mut entry| {
            entry.error_summary = entry
                .error_summary
                .as_deref()
                .map(|s| attempt_code(s).to_owned());
            entry
        })
        .take(HISTORY_LIMIT)
        .collect())
}

pub fn list_history(p: &ps_db::Partition) -> Result<V> {
    let destination = history_destination(p)?;
    let entries = history_entries(p, &format!("{HISTORY_KEY}:{destination}"))?;
    let last_audit = history_value(p, &format!("{AUDIT_KEY}:{destination}"))?;
    let last_audit = if last_audit.is_object() {
        last_audit
    } else {
        V::Null
    };
    Ok(json!({ "entries": entries, "lastAudit": last_audit }))
}

pub fn list_attempts(p: &ps_db::Partition) -> Result<V> {
    let destination = history_destination(p)?;
    Ok(V::Array(attempts::list_attempts(
        p,
        Some(&destination),
        attempts::LIMIT,
    )?))
}

fn attempt_failure(row: V) -> V {
    let kind: FailureKind =
        serde_json::from_value(row["errorCode"].clone()).unwrap_or(FailureKind::Unknown);
    let mut failure = kind.json(
        row["provider"].as_str().unwrap_or_default(),
        row["phase"].as_str().unwrap_or_default(),
        row["httpStatus"]
            .as_u64()
            .and_then(|n| u16::try_from(n).ok()),
    );
    failure["attemptId"] = row["attemptId"].clone();
    failure["retryAfterSeconds"] = row["retryAfterSeconds"].clone();
    failure["retryable"] = row["retryable"].clone();
    failure
}

pub fn get_sync_overview(p: &ps_db::Partition) -> Result<V> {
    let account = history_destination(p)?;
    let root = get(p, &format!("byos_history_root:{account}"), V::Null)?;
    let destination = root.as_str().unwrap_or(&account);
    let latest_attempt = attempts::list_attempts(p, Some(&account), 1)?.pop();
    let latest_failure = attempts::latest_failure(p, &account)?.map(attempt_failure);
    let mut last_sync: Option<String> =
        p.db.query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ',finished_at/1000.0,'unixepoch')
         FROM byos_sync_attempts WHERE destination_id=?1 AND coalesce(account_id,destination_id)=?2
           AND outcome='success' AND finished_at IS NOT NULL
           AND trigger_kind NOT IN ('audit','prune','diagnose','delete')
         ORDER BY finished_at DESC,rowid DESC LIMIT 1",
            params![destination, account],
            |row| row.get(0),
        )
        .optional()?;
    if last_sync.is_none() && root.is_null() {
        last_sync = history_entries(p, &format!("{HISTORY_KEY}:{destination}"))?
            .into_iter()
            .find(|e| {
                e.outcome == "success"
                    && !matches!(
                        e.trigger.as_str(),
                        "audit" | "prune" | "diagnose" | "delete"
                    )
            })
            .map(|e| e.finished_at);
    }
    // A fresh partition has no journal yet. Do not initialize or repair it
    // merely to render management information.
    let connected = get(p, "byos", V::Null)?["connected"] == true;
    let pending_known = connected && !root.is_null() && account != "unconfigured";
    let policy = super::SyncPolicy::load(p)?;
    let tables = policy.tables();
    let main_queued: usize = if p.db.table_exists(None, "journal_ops")? {
        Journal::count_pending(&p.db, destination, &tables)?
    } else if p.db.table_exists(None, "journal_outbox")? {
        p.db.query_row(
            "SELECT count(*) FROM journal_outbox o WHERE NOT EXISTS (
                SELECT 1 FROM journal_delivered d WHERE d.destination=? AND d.id=o.id)",
            [destination],
            |r| r.get(0),
        )?
    } else {
        0
    };
    let extension_queued =
        ps_sync_byos::extensions::journal::pending_count(&p.db, destination, policy.extensions)?;
    let conflicts: usize = if p.db.table_exists(None, "journal_conflicts")? {
        p.db.query_row(
            "SELECT count(*) FROM journal_conflicts c JOIN journal_ops o ON c.id=o.id WHERE o.live=1",
            [], |r| r.get(0),
        )?
    } else {
        0
    };
    let (pending_deletions, warnings) = super::deletions::pending_summary(p, destination)?;
    let total_pending = main_queued + extension_queued + pending_deletions;
    Ok(json!({
        "lastSyncAt": last_sync,
        "pendingKnown": pending_known,
        "pendingCount": total_pending,
        "pendingOps": total_pending,
        "pendingOpsForDestination": total_pending,
        "pendingOperations": main_queued,
        "pendingExtensionOperations": extension_queued,
        "pendingDeletions": pending_deletions,
        "conflictsCount": conflicts,
        "latestAttempt": latest_attempt,
        "retryAt": attempts::retry_at(p,&account)?,
        "latestFailure": latest_failure,
        "deletionWarnings": warnings,
    }))
}

pub struct LocalBookSummary {
    pub book_id: String,
    pub title: String,
    pub hash: String,
}

fn known_hashes(known_books: &[LocalBookSummary]) -> HashSet<String> {
    known_books.iter().map(|book| book.hash.clone()).collect()
}

fn hash_lookup(known_books: &[LocalBookSummary]) -> std::collections::HashMap<&str, (&str, &str)> {
    known_books
        .iter()
        .map(|book| {
            (
                book.hash.as_str(),
                (book.book_id.as_str(), book.title.as_str()),
            )
        })
        .collect()
}

pub fn audit_cloud(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    known_books: &[LocalBookSummary],
    control: &SyncControl,
) -> Result<V> {
    let known_hashes = known_hashes(known_books);
    let lookup = hash_lookup(known_books);
    let report = originals::audit_cloud_storage(
        &super::deletions::BookCloud(remote),
        &known_hashes,
        control,
    )?;
    let mut audit = serde_json::to_value(report)?;
    if let Some(books) = audit["books"].as_array_mut() {
        for book in books {
            let Some(hash) = book["hash"].as_str() else {
                continue;
            };
            if let Some((book_id, title)) = lookup.get(hash) {
                book["bookId"] = json!(book_id);
                book["title"] = json!(title);
            }
        }
    }
    committing(false)?;
    audit["auditedAt"] = json!(now());
    set(p, &target_key(p, AUDIT_KEY)?, &audit)?;
    Ok(audit)
}

pub fn prune_orphans(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    known_books: &[LocalBookSummary],
    control: &SyncControl,
) -> Result<V> {
    let known_hashes = known_hashes(known_books);
    let report = originals::prune_cloud_orphans(
        &super::deletions::BookCloud(remote),
        &known_hashes,
        control,
    )?;
    let bytes_transferred = report.freed_estimated_bytes;
    let audit = audit_cloud(p, remote, known_books, control)?;
    // The durable attempt ledger owns prune history now. Do not append a
    // second random-id legacy row for the same operation.
    Ok(json!({
        "report": report,
        "audit": audit,
        "bytesTransferred": bytes_transferred
    }))
}

pub struct BookTransferInfo<'a> {
    pub book_id: &'a str,
    pub title: &'a str,
    pub hash: &'a str,
    pub size: usize,
    pub concurrency: usize,
}

// The versioned original adapter parses manifest JSON before validating
// its fields. Preserve the source error while giving malformed JSON the
// same classification as a well-formed but invalid manifest.
fn original_result<T>(result: Result<T>) -> Result<T> {
    match result {
        Err(error) if error.is::<serde_json::Error>() => {
            Err(error.context("invalid original manifest"))
        }
        other => other,
    }
}

pub fn upload_original_resumable(
    remote: &(impl Cloud + Sync),
    source: &Path,
    info: &BookTransferInfo<'_>,
    control: &SyncControl,
) -> Result<()> {
    let prefix = format!("vault/books/{}/", info.hash);
    let existing_keys: HashSet<String> = remote.list(&prefix)?.into_iter().collect();
    let params = ChunkTransferParams {
        hash: info.hash,
        size: info.size,
        concurrency: info.concurrency,
        control,
        book_id: info.book_id,
        book_title: info.title,
    };
    original_result(originals::upload_versioned(
        remote,
        source,
        &existing_keys,
        &params,
    ))
}

pub fn download_original_resumable(
    remote: &(impl Cloud + Sync),
    dest: &Path,
    info: &BookTransferInfo<'_>,
    control: &SyncControl,
) -> Result<()> {
    let params = ChunkTransferParams {
        hash: info.hash,
        size: info.size,
        concurrency: info.concurrency,
        control,
        book_id: info.book_id,
        book_title: info.title,
    };
    original_result(originals::download_versioned(remote, dest, &params))
}

pub fn resolve_all_conflicts(p: &ps_db::Partition, resolution: &str) -> Result<usize> {
    ensure!(
        matches!(resolution, "keep_both" | "keep_local" | "keep_remote"),
        "invalid conflict resolution"
    );
    let journal = Journal::open(&p.db)?;
    // Freeze the remote operation identities, not the UI ids. Resolving one
    // pair changes the displayed head (and therefore every other view id).
    let tx = rusqlite::Transaction::new_unchecked(&p.db, rusqlite::TransactionBehavior::Immediate)?;
    let snapshot = tx
        .prepare(
            "SELECT o.entity,c.id FROM journal_conflicts c JOIN journal_ops o ON o.id=c.id
         WHERE o.live=1 ORDER BY o.entity,c.id",
        )?
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for group in snapshot.chunk_by(|a, b| a.0 == b.0) {
        ensure!(
            group.len() == 1 || resolution != "keep_remote",
            "同一记录有多个云端版本，请逐项选择或全部保留"
        );
        for (entity, remote) in group {
            let id: String = tx.query_row(
                "SELECT json_extract(c.data,'$.id') FROM journal_conflicts c JOIN journal_ops o ON c.id=o.id
                 WHERE o.entity=? AND c.id=? AND o.live=1", params![entity,remote], |r|r.get(0))?;
            let resolved = match journal.resolve_in(
                &tx,
                &id,
                resolution == "keep_remote",
                resolution == "keep_both",
            ) {
                Err(error) if unsupported_conflict_resolution(&error) => {
                    journal.resolve_in(&tx, &id, false, true)?
                }
                other => other?,
            };
            ensure!(resolved, "本机内容已更改，请重新确认冲突");
        }
    }
    tx.commit()?;
    Ok(snapshot.len())
}

fn unsupported_conflict_resolution(error: &anyhow::Error) -> bool {
    error.downcast_ref::<ps_sync_byos::JournalIssue>()
        == Some(&ps_sync_byos::JournalIssue::UnsupportedConflict)
}

pub fn parse_batch_book_ids(args: &V) -> Result<(Vec<String>, &'static str)> {
    let values = args
        .get("bookIds")
        .and_then(V::as_array)
        .context("bookIds must be an array")?;
    ensure!(
        (1..=500).contains(&values.len()),
        "bookIds count out of range"
    );
    let mut seen = HashSet::with_capacity(values.len());
    let mut book_ids = Vec::with_capacity(values.len());
    for value in values {
        let book_id = value.as_str().context("bookIds must contain strings")?;
        ensure!(!book_id.trim().is_empty(), "bookId must not be empty");
        ensure!(seen.insert(book_id), "bookIds must be unique");
        book_ids.push(book_id.to_owned());
    }
    let action = match args.get("action").and_then(V::as_str) {
        Some("include") => "include",
        Some("exclude") => "exclude",
        Some("delete_cloud") => "delete_cloud",
        _ => anyhow::bail!("invalid batch action"),
    };
    Ok((book_ids, action))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ps_sync_byos::CloudObjectMissing;
    use std::collections::BTreeMap;

    fn test_partition() -> Result<(tempfile::TempDir, ps_db::Partition)> {
        let root = tempfile::tempdir()?;
        let partition = ps_db::Partition::open(&root.path().join("partition"), "device")?;
        partition.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT",
        )?;
        Ok((root, partition))
    }

    static SYNC_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn cancel_guard_does_not_clear_a_newer_sync() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (old_guard, old) = begin_sync_with_emitter(|_| panic!("stale progress emitted"));
        let (new_guard, new) = begin_sync_with_emitter(|_| {});
        drop(old_guard);
        old.emit(sync_progress(SyncPhase::Completed, "stale"));
        assert_eq!(current_sync_state()?["progress"]["phase"], "preparing");
        assert!(Arc::ptr_eq(&active_control().unwrap().cancel, &new.cancel));
        assert_eq!(
            cancel_active()?,
            json!({ "cancelled": true,"state":"queued_cancelled" })
        );
        assert!(new.is_cancelled());
        assert!(!old.is_cancelled());
        drop(new_guard);
        assert!(active_control().is_none());
        assert_eq!(
            cancel_active()?,
            json!({ "cancelled": false,"state":"already_finished" })
        );
        Ok(())
    }

    #[test]
    fn dropping_cancelled_sync_clears_progress_and_cancellation_flag() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (guard, control) = begin_sync_with_emitter(|_| {});
        assert_eq!(
            cancel_active()?,
            json!({ "cancelled": true,"state":"queued_cancelled" })
        );
        assert!(control.is_cancelled());

        drop(guard);
        assert_eq!(
            current_sync_state()?,
            json!({ "syncing": false, "progress": null })
        );
        assert_eq!(
            cancel_active()?,
            json!({ "cancelled": false,"state":"already_finished" })
        );
        Ok(())
    }

    #[test]
    fn current_sync_state_tracks_each_update_until_drop() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let idle = json!({ "syncing": false, "progress": null });
        assert_eq!(current_sync_state()?, idle);
        let (guard, control) = begin_sync_with_emitter(|update| {
            assert_eq!(current_sync_state().unwrap()["progress"], json!(update));
        });
        let initial = current_sync_state()?;
        assert_eq!(initial["syncing"], true);
        assert_eq!(initial["progress"]["phase"], "preparing");
        assert_eq!(initial["progress"]["message"], "正在准备同步");

        let mut update = sync_progress(SyncPhase::OriginalsUpload, "上传中");
        update.total_items = 2;
        control.emit(update.clone());
        update.completed_items = 1;
        control.emit(update.clone());
        assert_eq!(
            current_sync_state()?["progress"]["completedItems"],
            json!(update.completed_items)
        );
        drop(guard);
        control.emit(sync_progress(SyncPhase::Completed, "late"));
        assert_eq!(current_sync_state()?, idle);
        Ok(())
    }

    #[test]
    fn active_control_shares_cancellation_only_while_guard_is_alive() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        assert!(active_control().is_none());
        let (guard, control) = begin_sync_with_emitter(|_| {});
        let active = active_control().context("missing control")?;
        assert!(!active.is_cancelled());
        cancel_active()?;
        assert!(active.is_cancelled());
        assert!(control.is_cancelled());
        drop(guard);
        assert!(active_control().is_none());
        Ok(())
    }

    #[test]
    fn cancelled_reconciliation_leaves_pending_intents_untouched() -> Result<()> {
        use crate::sync::deletions::{Deletion, reconcile};

        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (_root, partition) = test_partition()?;
        let remote = MemoryCloud::new([]);
        for (hash, published) in [("a", false), ("b", true)] {
            let record = Deletion::Pending {
                identity: hash.into(),
                token: "<REDACTED>".into(),
                published,
            };
            set(
                &partition,
                &format!("byos_delete:test:{hash}"),
                &json!(record),
            )?;
        }
        let (_guard, _) = begin_sync_with_emitter(|_| panic!("cancelled deletion started"));
        cancel_active()?;
        let records = reconcile(&partition, &remote, "test")?;
        assert_eq!(records.len(), 2);
        assert!(matches!(
            records["a"],
            Deletion::Pending {
                published: false,
                ..
            }
        ));
        assert!(matches!(
            records["b"],
            Deletion::Pending {
                published: true,
                ..
            }
        ));
        Ok(())
    }

    #[test]
    fn network_preferences_validate_persist_and_apply() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (_root, p) = test_partition()?;
        let previous = ps_sync_byos::default_network_config();
        let defaults = json!({"proxyMode":"system","proxyUrl":null,"weakNetworkMode":false,"mobileDataOriginals":false,"apiProxyMode":"auto","updaterProxyMode":"inherit","apiProxyUrl":null,"updaterProxyUrl":null});
        assert_eq!(get_network_prefs(&p)?, defaults);
        assert_eq!(save_network_prefs(&p, &defaults)?, defaults);
        let direct = json!({"proxyMode":"direct","proxyUrl":null,"weakNetworkMode":true,"mobileDataOriginals":false,"apiProxyMode":"auto","updaterProxyMode":"inherit","apiProxyUrl":null,"updaterProxyUrl":null});
        let mut input = direct.clone();
        input["proxyUrl"] = json!("unused");
        assert_eq!(save_network_prefs(&p, &input)?, direct);
        assert_eq!(get_network_prefs(&p)?, direct);
        let cfg = ps_sync_byos::default_network_config();
        assert!(matches!(cfg.proxy_mode, ProxyMode::Direct));
        assert!(cfg.proxy_url.is_none());
        assert!(cfg.weak_network_mode);

        let url = "http://127.0.0.1:7890";
        let custom = json!({"proxyMode":"custom","proxyUrl":url,"weakNetworkMode":true,"mobileDataOriginals":false,"apiProxyMode":"auto","updaterProxyMode":"inherit","apiProxyUrl":null,"updaterProxyUrl":null});
        let mut input = custom.clone();
        input["proxyUrl"] = json!(format!(" {url} "));
        assert_eq!(save_network_prefs(&p, &input)?, custom);
        for bad in [
            json!("socks4://127.0.0.1:7890"),
            json!(""),
            json!("  "),
            V::Null,
        ] {
            input["proxyUrl"] = bad;
            assert!(save_network_prefs(&p, &input).is_err());
        }
        for bad in [
            json!({"proxyMode":"invalid","weakNetworkMode":false}),
            json!({"proxyMode":"system","weakNetworkMode":"false"}),
        ] {
            assert!(save_network_prefs(&p, &bad).is_err());
        }
        assert_eq!(get_network_prefs(&p)?, custom);
        assert!(matches!(
            ps_sync_byos::default_network_config().proxy_mode,
            ProxyMode::Custom
        ));
        ps_sync_byos::set_default_network_config(parse_network_prefs(&defaults)?.0)?;
        load_and_apply_network_prefs(&p);
        let cfg = ps_sync_byos::default_network_config();
        assert!(matches!(cfg.proxy_mode, ProxyMode::Custom));
        assert_eq!(cfg.proxy_url.as_deref(), Some(url));
        assert!(cfg.weak_network_mode);

        p.db.execute(
            "UPDATE client_settings SET value='{' WHERE key=?",
            [NETWORK_PREFS_KEY],
        )?;
        load_and_apply_network_prefs(&p);
        assert_eq!(get_network_prefs(&p)?, defaults);
        let cfg = ps_sync_byos::default_network_config();
        assert!(matches!(cfg.proxy_mode, ProxyMode::System));
        assert!(!cfg.weak_network_mode);
        ps_sync_byos::set_default_network_config(previous)?;
        Ok(())
    }

    #[test]
    fn failed_commit_restores_live_network_config() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (_root, p) = test_partition()?;
        let previous = ps_sync_byos::default_network_config();
        p.db.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TEMP TABLE prefs_parent(id INTEGER PRIMARY KEY);
             CREATE TEMP TABLE prefs_child(id INTEGER REFERENCES prefs_parent(id)
                 DEFERRABLE INITIALLY DEFERRED);
             CREATE TEMP TRIGGER fail_prefs_commit AFTER INSERT ON client_settings
             BEGIN INSERT INTO prefs_child VALUES(1); END;",
        )?;
        let prefs = json!({"proxyMode":"direct","weakNetworkMode":!previous.weak_network_mode});
        assert!(save_network_prefs(&p, &prefs).is_err());
        assert_eq!(
            ps_sync_byos::default_network_config().weak_network_mode,
            previous.weak_network_mode
        );
        assert_eq!(get_network_prefs(&p)?["proxyMode"], "system");
        Ok(())
    }

    #[test]
    fn network_error_summaries_hide_request_details() {
        for (cause, expected) in [
            ("407", "代理连接失败，请检查代理设置"),
            ("proxy connection failed", "代理连接失败，请检查代理设置"),
            (
                "TLS certificate UnknownIssuer",
                "安全连接失败，请检查代理或系统时间",
            ),
            (
                "SSL connection failed",
                "安全连接失败，请检查代理或系统时间",
            ),
            ("DNS lookup failed", "无法解析云盘域名，请检查网络或代理"),
            ("resolve ENOTFOUND", "无法解析云盘域名，请检查网络或代理"),
            ("connection timed out", "云端请求超时"),
            ("403", "云端权限不足"),
            ("429", "云端请求过于频繁"),
            ("409", "云端数据冲突"),
            ("503", "云端服务暂时不可用"),
            ("broken pipe", "网络连接失败"),
        ] {
            let error = anyhow::anyhow!("{cause}").context("https://example.invalid/<REDACTED>");
            assert_eq!(sanitize_error_summary(&error), expected);
        }
        let cancelled = anyhow::Error::new(SyncCancelled).context("proxy <REDACTED>");
        assert_eq!(sanitize_error_summary(&cancelled), "已取消同步");
        let missing = anyhow::Error::new(CloudObjectMissing).context("DNS <REDACTED>");
        assert_eq!(sanitize_error_summary(&missing), "云端文件缺失");
    }

    #[test]
    fn cancelled_batch_terminal_matches_confirmed_receipts() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (mut job, _) = begin_sync_with_emitter(|_| {});
        let (tx, rx) = std::sync::mpsc::channel();
        job.terminal = Some(Box::new(move |value| tx.send(value).unwrap()));
        let id = job.id.clone();
        job.run(|| {
            started()?;
            assert_eq!(cancel_job(Some(&id))?["state"], "accepted");
            seal_deletion();
            Ok(json!({"results":[{"state":"confirmed"},{"state":"skipped"}],"deletionOutcome":"partial"}))
        })?;
        assert_eq!(rx.try_recv()?["phase"], "partial");
        assert!(rx.try_recv().is_err());
        Ok(())
    }

    #[test]
    fn every_job_exit_emits_exactly_one_unthrottled_terminal() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        for phase in ["completed", "failed", "partial", "cancelled", "dropped"] {
            let (mut job, control) = begin_sync_with_emitter(|_| {});
            let (tx, rx) = std::sync::mpsc::channel();
            job.terminal = Some(Box::new(move |value| tx.send(value).unwrap()));
            let id = job.id.clone();
            for _ in 0..2 {
                control.emit(sync_progress(SyncPhase::Preparing, "准备"));
            }
            let seq = current_sync_state()?["seq"].as_u64().unwrap();
            if phase == "cancelled" {
                assert_eq!(cancel_job(Some(&id))?["state"], "queued_cancelled");
            }
            if phase == "dropped" {
                drop(job);
            } else {
                let _ = job.run(|| match phase {
                    "failed" => anyhow::bail!("network failure"),
                    "partial" => Ok(json!({"results":[{"state":"pending"}]})),
                    "cancelled" => panic!("cancelled before start"),
                    _ => Ok(V::Null),
                });
            }
            let events = rx.try_iter().collect::<Vec<_>>();
            assert_eq!(events.len(), 1);
            let event = &events[0];
            assert_eq!(
                event["phase"],
                if phase == "dropped" { "failed" } else { phase }
            );
            assert_eq!(event["jobId"], id);
            assert!(event["seq"].as_u64().unwrap() > seq);
            assert_eq!(event["cancellable"], false);
            assert_eq!(event["errorSummary"].is_string(), phase != "completed");
            assert_eq!(cancel_job(Some(&id))?["state"], "already_finished");
        }
        Ok(())
    }

    #[test]
    fn accepted_stop_wins_in_flight_error_but_cannot_relabel_sealed_failure() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        for stopped in [true, false] {
            let (_dir, p) = test_partition()?;
            let (tx, rx) = std::sync::mpsc::channel();
            let (mut job, _) = begin_sync_with_emitter(|_| {});
            job.terminal = Some(Box::new(move |v| {
                let _ = tx.send(v);
            }));
            let id = job.id.clone();
            let error = job
                .run(|| {
                    started()?;
                    if stopped {
                        assert_eq!(cancel_job(Some(&id))?["state"], "accepted");
                    }
                    append_history(
                        &p,
                        SyncHistoryEntry {
                            id: id.clone(),
                            started_at: now(),
                            finished_at: now(),
                            trigger: "manual".into(),
                            outcome: "error".into(),
                            duration_ms: 0,
                            uploaded_books: 0,
                            downloaded_books: 0,
                            bytes_transferred: 0,
                            conflicts_count: 0,
                            omitted_count: 0,
                            error_summary: Some("timeout".into()),
                        },
                    )?;
                    assert_eq!(cancel_job(Some(&id))?["state"], "already_finished");
                    anyhow::bail!("timeout")
                })
                .unwrap_err();
            assert_eq!(error.is::<SyncCancelled>(), stopped);
            assert_eq!(
                rx.try_recv()?["phase"],
                if stopped { "cancelled" } else { "failed" }
            );
            assert!(rx.try_recv().is_err());
        }
        Ok(())
    }

    #[test]
    fn progress_edges_emit_once_even_within_the_same_interval() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (tx, rx) = std::sync::mpsc::channel();
        let (_job, control) = begin_sync_with_emitter(move |v| tx.send(v.clone()).unwrap());
        control.emit(sync_progress(SyncPhase::Preparing, "queued"));
        ps_sync_byos::with_active_control(&control, || -> Result<()> {
            started()?;
            started()?;
            committing(false)?;
            committing(false)
        })?;
        let events = rx.try_iter().collect::<Vec<_>>();
        assert_eq!(events.len(), 3);
        assert_eq!(events[0]["queued"], true);
        assert_eq!(events[1]["queued"], false);
        assert_eq!(events[1]["cancellable"], true);
        assert_eq!(events[2]["cancellable"], false);
        assert!(
            events
                .windows(2)
                .all(|w| w[0]["seq"].as_u64() < w[1]["seq"].as_u64())
        );
        Ok(())
    }

    #[test]
    fn jobs_reject_late_cancel_and_preserve_order() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (first, control) = begin_sync_with_emitter(|_| {});
        let seq = current_sync_state()?["seq"].as_u64().unwrap();
        let (second, queued) = begin_sync_with_emitter(|_| {});
        assert_eq!(cancel_job(Some(&second.id))?["state"], "queued_cancelled");
        assert!(queued.is_cancelled() && !control.is_cancelled());
        ps_sync_byos::with_active_control(&control, || -> Result<()> {
            started()?;
            control.emit(sync_progress(SyncPhase::Auditing, "核查"));
            assert!(current_sync_state()?["seq"].as_u64().unwrap() > seq);
            committing(false)?;
            assert_eq!(cancel_job(Some(&first.id))?["state"], "committing");
            assert_eq!(current_sync_state()?["cancellable"], false);
            Ok(())
        })?;
        drop(second);
        drop(first);
        assert_eq!(cancel_active()?["state"], "already_finished");
        for phase in [
            SyncPhase::Failed,
            SyncPhase::Partial,
            SyncPhase::Cancelled,
            SyncPhase::Completed,
        ] {
            let mut throttle = ProgressThrottle::default();
            let terminal = sync_progress(phase, "结束");
            assert!(should_emit(&mut throttle, &terminal) && should_emit(&mut throttle, &terminal));
        }
        Ok(())
    }
    #[test]
    fn history_and_audit_are_target_scoped_and_independently_clearable() -> Result<()> {
        let (_root, p) = test_partition()?;
        set(&p, "byos_history_destination", &json!("one"))?;
        set(&p, "byos_last_audit:one", &json!({"bookCount":3}))?;
        set(&p, "byos_originals_destination", &json!("checkpoint"))?;
        set(&p, "byos_history_destination", &json!("two"))?;
        assert!(list_history(&p)?["lastAudit"].is_null());
        clear_history(&p, &json!({"clearAudit":true}))?;
        set(&p, "byos_history_destination", &json!("one"))?;
        assert_eq!(clear_history(&p, &json!({}))?["lastAudit"]["bookCount"], 3);
        assert!(
            clear_history(&p, &json!({"clearAudit":true,"clearHistory":false}))?["lastAudit"]
                .is_null()
        );
        assert_eq!(
            get(&p, "byos_originals_destination", V::Null)?,
            "checkpoint"
        );
        Ok(())
    }
    #[test]
    fn invalid_envelope_and_unlisted_stream_have_distinct_safe_codes() {
        for (raw, code) in [
            (
                "invalid_translation_key_envelope",
                "invalid_translation_key_envelope",
            ),
            (
                "extension_listing_incomplete",
                "extension_listing_incomplete",
            ),
            ("segment_invalid", "journal_invalid"),
        ] {
            let error = anyhow::anyhow!("{raw}: arbitrary_untrusted_text");
            let failure = classify_failure(&error, "", "s3", "metadata");
            assert_eq!(failure["code"], code);
            assert_eq!(attempt_code(code), code);
            assert!(!sanitize_error_summary(&error).contains("arbitrary_untrusted_text"));
        }
    }
    #[test]
    fn routes_validate_socks_and_mobile_policy() -> Result<()> {
        let (_root, p) = test_partition()?;
        for scheme in ["socks5", "socks5h", "https", "http"] {
            let url = format!("{scheme}://127.0.0.1:1080");
            let (_, v) = parse_network_prefs(
                &json!({"proxyMode":"custom","proxyUrl":url,"weakNetworkMode":false,
                "apiProxyMode":"direct","updaterProxyMode":"custom","updaterProxyUrl":url}),
            )?;
            assert_eq!(v["mobileDataOriginals"], false);
            assert_eq!(v["updaterProxyUrl"], url);
        }
        assert!(!allow_originals(
            &p,
            &json!({"automatic":true,"networkType":"cellular"})
        )?);
        assert!(allow_originals(
            &p,
            &json!({"automatic":true,"networkType":"wifi"})
        )?);
        assert!(allow_originals(&p, &json!({"networkType":"cellular"}))?);
        assert!(!allow_originals(
            &p,
            &json!({"networkType":"cellular","trigger":"auto_launch"})
        )?);
        let mut network = ps_sync_byos::SystemNetworkSnapshot {
            source: "android".into(),
            network_type: "wifi".into(),
            metered: true,
            ..Default::default()
        };
        assert!(!automatic_originals(&network, Some("wifi"), false));
        network.metered = false;
        assert!(automatic_originals(&network, Some("wifi"), false));
        network.vpn_active = true;
        assert!(!automatic_originals(&network, Some("ethernet"), false));
        network.vpn_active = false;
        network.source = "android-fallback".into();
        network.network_type = "unknown".into();
        assert!(!automatic_originals(&network, Some("wifi"), false));
        network.source = "wininet".into();
        network.network_type = "ethernet".into();
        assert!(!automatic_originals(&network, Some("unknown"), false));
        network.network_type = "cellular".into();
        assert!(!automatic_originals(&network, Some("wifi"), false));
        assert!(automatic_originals(&network, Some("cellular"), true));
        network.network_type = "offline".into();
        assert!(!automatic_originals(&network, Some("wifi"), true));
        assert!(!automatic_originals(
            &Default::default(),
            Some("unknown"),
            false
        ));
        Ok(())
    }
    #[test]
    fn policy_helpers_accept_known_modes_and_bound_concurrency() -> Result<()> {
        assert_eq!(DEFAULT_AUTO_SYNC_MODE, "smart");
        assert_eq!(DEFAULT_SYNC_CONCURRENCY, 3);
        assert_eq!(validate_auto_sync_mode("off")?, "off");
        assert_eq!(validate_auto_sync_mode("launch")?, "launch");
        assert_eq!(validate_auto_sync_mode("smart")?, "smart");
        assert!(validate_auto_sync_mode("manual").is_err());
        assert_eq!(clamp_concurrency(0), 1);
        assert_eq!(clamp_concurrency(4), 4);
        assert_eq!(clamp_concurrency(99), 4);
        Ok(())
    }

    fn history_entry(entry_id: &str) -> SyncHistoryEntry {
        SyncHistoryEntry {
            id: entry_id.into(),
            started_at: now(),
            finished_at: now(),
            duration_ms: 1,
            trigger: "manual".into(),
            outcome: "success".into(),
            uploaded_books: 0,
            downloaded_books: 0,
            bytes_transferred: 0,
            conflicts_count: 0,
            omitted_count: 0,
            error_summary: None,
        }
    }

    #[test]
    fn corrupt_history_recovers_and_keeps_valid_siblings_per_destination() -> Result<()> {
        let (_root, p) = test_partition()?;
        set(&p, "byos_history_destination", &json!("one"))?;
        for key in ["byos_sync_history:one", "byos_last_audit:one"] {
            p.db.execute(
                "INSERT INTO client_settings(key,value) VALUES(?1,'{')",
                [key],
            )?;
        }
        assert_eq!(list_history(&p)?, json!({"entries":[],"lastAudit":null}));
        append_history(&p, history_entry("one"))?;
        let first = list_history(&p)?["entries"][0].clone();
        assert_eq!(first["id"], "one");
        set(
            &p,
            "byos_sync_history:one",
            &json!([null, {"id":1}, first, false]),
        )?;
        append_history(&p, history_entry("two"))?;
        set(&p, "byos_history_destination", &json!("two"))?;
        assert_eq!(list_history(&p)?["entries"], json!([]));
        append_history(&p, history_entry("three"))?;
        set(&p, "byos_history_destination", &json!("one"))?;
        let entries = &list_history(&p)?["entries"];
        assert_eq!(entries.as_array().unwrap().len(), 2);
        assert_eq!(entries[0]["id"], "two");
        assert_eq!(entries[1]["id"], "one");
        Ok(())
    }

    #[test]
    fn preflight_failures_and_cancel_finish_once_without_provider_details() -> Result<()> {
        let (_root, p) = test_partition()?;
        for (phase, status) in [("auth", 401), ("root", 404)] {
            let id = begin_attempt(&p, "a", "gdrive", "manual")?;
            let err = anyhow::anyhow!("cloud HTTP {status} synthetic_detail");
            assert!(finish_open::<()>(&p, &id, "gdrive", phase, Err(err)).is_err());
            attempts::finalize_attempt(&p, &id, attempts::AttemptUpdate::success())?;
            let attempts = list_attempts(&p)?;
            let row = &attempts[0];
            assert_eq!(row["attemptId"], id);
            assert_eq!(row["outcome"], "error");
            assert_eq!(row["phase"], phase);
            assert_eq!(row["httpStatus"], status);
            if status == 404 {
                assert_eq!(row["errorCode"], "root_missing");
            }
            assert!(!attempts.to_string().contains("synthetic_detail"));
        }
        let id = begin_attempt(&p, "a", "gdrive", "auto")?;
        let error =
            finish_open::<()>(&p, &id, "gdrive", "root", Err(SyncCancelled.into())).unwrap_err();
        assert!(error.is::<SyncCancelled>());
        attempts::finalize_attempt(&p, &id, attempts::AttemptUpdate::success())?;
        assert_eq!(list_attempts(&p)?[0]["outcome"], "cancelled");
        assert_eq!(list_attempts(&p)?.as_array().unwrap().len(), 3);
        assert!(get_sync_overview(&p)?["lastSyncAt"].is_null());
        Ok(())
    }

    #[test]
    fn account_history_follows_verified_roots_and_keeps_progress_separate() -> Result<()> {
        let (_root, p) = test_partition()?;
        Journal::open(&p.db)?;
        p.db.execute_batch(
            "INSERT INTO journal_ops(id,hash,entity,data,live)
             VALUES('pending','h1','e1','{\"table\":\"marks\"}',1);
             INSERT INTO journal_publications VALUES('pending');
             INSERT INTO journal_delivered VALUES('a-one','pending');",
        )?;
        set(&p, "byos", &json!({"connected":true}))?;
        let old = attempts::record_start(&p, "a-one", "gdrive", "auto")?;
        attempts::finalize_attempt(&p, &old, attempts::AttemptUpdate::success())?;
        append_history_for_account(&p, "a-one", history_entry("prior"))?;
        let id = begin_attempt(&p, "a", "gdrive", "manual")?;
        assert_eq!(list_attempts(&p)?.as_array().unwrap().len(), 1);
        finish_open(&p, &id, "gdrive", "auth", Ok(()))?;
        bind_attempt_root(&p, &id, "a", "a-one")?;
        assert_eq!(list_attempts(&p)?.as_array().unwrap().len(), 2);
        assert_eq!(list_history(&p)?["entries"][0]["id"], "prior");
        assert_eq!(get_sync_overview(&p)?["pendingOperations"], 0);
        attempts::finalize_attempt(&p, &id, attempts::AttemptUpdate::success())?;
        let later = begin_attempt(&p, "a", "gdrive", "auto")?;
        bind_attempt_root(&p, &later, "a", "a-two")?;
        assert!(bind_attempt_root(&p, &later, "a", "a-one").is_err());
        let overview = get_sync_overview(&p)?;
        assert_eq!(overview["pendingOperations"], 1);
        assert_eq!(overview["pendingKnown"], true);
        assert_eq!(overview["pendingOpsForDestination"], 1);
        assert!(overview["lastSyncAt"].is_null());
        let other = begin_attempt(&p, "b", "gdrive", "auto")?;
        assert!(bind_attempt_root(&p, &other, "b", "a-one").is_err());
        bind_attempt_root(&p, &other, "b", "b-one")?;
        assert_eq!(list_attempts(&p)?.as_array().unwrap().len(), 1);
        assert_eq!(list_history(&p)?["entries"], json!([]));
        attempts::finalize_attempt(&p, &other, attempts::AttemptUpdate::success())?;
        select_history_account(&p, "a")?;
        clear_history(&p, &json!({}))?;
        assert_eq!(list_attempts(&p)?.as_array().unwrap().len(), 1);
        assert_eq!(list_attempts(&p)?[0]["attemptId"], later);
        assert_eq!(attempts::recover_interrupted_attempts(&p)?, 1);
        assert_eq!(attempts::recover_interrupted_attempts(&p)?, 0);
        attempts::finalize_attempt(&p, &later, attempts::AttemptUpdate::success())?;
        assert_eq!(list_attempts(&p)?[0]["outcome"], "interrupted");
        select_history_account(&p, "b")?;
        assert_eq!(list_attempts(&p)?[0]["attemptId"], other);
        assert!(get_sync_overview(&p)?["latestFailure"].is_null());
        Ok(())
    }

    #[test]
    fn batch_resolution_preserves_three_branches_of_one_mark() -> Result<()> {
        let (_root, local) = test_partition()?;
        let journal = Journal::open(&local.db)?;
        local.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','a',1)",
            [],
        )?;
        journal.capture_local()?;
        for text in ["b", "c"] {
            let (_peer_dir, peer) = test_partition()?;
            peer.db.execute(
                "INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note',?,1)",
                [text],
            )?;
            let other = Journal::open(&peer.db)?;
            other.capture_local()?;
            let segment = ps_sync_byos::Segment::new(text, 1, 1, None, &other.versions()?)?;
            journal.replay(&segment.path, &segment.bytes)?;
        }
        journal.apply_cloud()?;
        assert_eq!(journal.pending_conflicts()?.len(), 2);
        assert!(resolve_all_conflicts(&local, "keep_remote").is_err());
        local.db.execute_batch(
            "CREATE TRIGGER reject_second_copy BEFORE INSERT ON marks
            WHEN NEW.id LIKE 'conflict_%' AND EXISTS(SELECT 1 FROM marks WHERE id LIKE 'conflict_%')
            BEGIN SELECT RAISE(ABORT, 'write failed'); END",
        )?;
        assert!(resolve_all_conflicts(&local, "keep_both").is_err());
        assert_eq!(journal.pending_conflicts()?.len(), 2);
        assert_eq!(
            local
                .db
                .query_row("SELECT count(*) FROM marks", [], |r| r.get::<_, usize>(0))?,
            1
        );
        local.db.execute_batch("DROP TRIGGER reject_second_copy")?;
        assert_eq!(resolve_all_conflicts(&local, "keep_both")?, 2);
        assert!(journal.pending_conflicts()?.is_empty());
        assert_eq!(
            local
                .db
                .query_row("SELECT count(DISTINCT note) FROM marks", [], |r| r
                    .get::<_, i64>(0))?,
            3
        );
        Ok(())
    }

    #[test]
    fn batch_resolution_only_replaces_marks_and_preserves_progress_as_a_copy() -> Result<()> {
        for (choice, expected) in [("keep_local", "local"), ("keep_remote", "remote")] {
            let (_local_dir, local) = test_partition()?;
            let (_peer_dir, peer) = test_partition()?;
            for (p, text, chapter) in [(&local, "local", 1), (&peer, "remote", 2)] {
                p.db.execute_batch(
                    "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
                     VALUES('book','local','book','Reading','TXT',1)",
                )?;
                p.db.execute(
                    "INSERT INTO reading_progress(book_id,current_locator,updated_at)
                     VALUES('book',?,1)",
                    [json!({"chapterIndex":chapter,"paragraphIndex":0}).to_string()],
                )?;
                p.db.execute(
                    "INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note',?,1)",
                    [text],
                )?;
                Journal::open(&p.db)?.capture_local()?;
            }
            let ops = Journal::open(&peer.db)?.versions()?;
            let segment = ps_sync_byos::Segment::new("peer", 1, 1, None, &ops)?;
            let journal = Journal::open(&local.db)?;
            journal.replay(&segment.path, &segment.bytes)?;
            journal.apply_cloud()?;
            assert_eq!(resolve_all_conflicts(&local, choice)?, 2);
            assert!(journal.pending_conflicts()?.is_empty());
            let note: String =
                local
                    .db
                    .query_row("SELECT note FROM marks WHERE id='m'", [], |r| r.get(0))?;
            assert_eq!(note, expected);
            let chapter: i64 = local.db.query_row(
                "SELECT json_extract(current_locator,'$.chapterIndex') FROM reading_progress WHERE book_id='book'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(chapter, 1);
            let copy: String = local.db.query_row(
                "SELECT note FROM marks WHERE id LIKE 'conflict_%' AND anchor_state='detached'",
                [],
                |r| r.get(0),
            )?;
            assert!(copy.contains("第3章"));
        }
        assert!(!unsupported_conflict_resolution(&anyhow::anyhow!(
            "unsupported conflict"
        )));
        Ok(())
    }

    #[test]
    fn drive_cooldowns_keep_the_transfer_phase_and_retry_delay() -> Result<()> {
        for (status, code, expected) in [
            (403, "rate_limited", "rate_limited"),
            (429, "rate_limited", "rate_limited"),
            (503, "gdrive_unavailable", "service_unavailable"),
        ] {
            let raw = anyhow::Error::new(ps_sync_byos::drive::DriveHttpError {
                status,
                code,
                retry_after: Some(20),
            });
            let public = ps_sync_byos::error::classify_sync_error(
                &raw,
                ps_sync_byos::SyncStage::UploadingSegments,
                "gdrive",
            );
            assert!(public.retryable);
            assert_eq!(public.retry_after_seconds, Some(20));
            let safe = classified_error(transport_failure(&raw).context("transport")?, &raw);
            let failure = classify_failure(&safe, "a", "gdrive", "metadataUpload");
            let update = attempts::AttemptUpdate::failure(&failure);
            assert_eq!(update.phase, "metadataUpload");
            assert_eq!(update.error_code, Some(expected));
            assert_eq!(update.http_status, Some(status));
            assert!(update.retryable);
            assert_eq!(update.retry_after_seconds, Some(20));
        }
        Ok(())
    }

    #[test]
    fn classified_cooldown_survives_ledger_and_overview() -> Result<()> {
        let (_root, p) = test_partition()?;
        for status in [429, 503] {
            let raw = anyhow::anyhow!("cloud HTTP {status} Retry-After 20s private");
            let safe = classified_error(transport_failure(&raw).unwrap(), &raw);
            let failure = classify_failure(&safe, "a", "webdav", "journal");
            assert_eq!(failure["retryAfterSeconds"], 20);
            assert_eq!(failure["httpStatus"], status);
            let id = begin_attempt(&p, "a", "webdav", "manual")?;
            attempts::finalize_attempt(&p, &id, attempts::AttemptUpdate::failure(&failure))?;
            let overview = get_sync_overview(&p)?;
            assert_eq!(overview["latestFailure"]["retryAfterSeconds"], 20);
            let later = begin_attempt(&p, "a", "webdav", "audit")?;
            attempts::finalize_attempt(&p, &later, attempts::AttemptUpdate::success())?;
            let refresh = get_sync_overview(&p)?;
            assert_eq!(refresh["retryAt"], overview["retryAt"]);
            assert!(refresh["retryAt"].as_i64().unwrap() > super::super::now_ms());
            let args = json!({"trigger":"auto_launch"});
            assert!(!super::super::automatic_job_allowed(&p, "a", &args)?);
            assert!(super::super::automatic_job_allowed(&p, "b", &args)?);
            assert!(!overview.to_string().contains("private"));
        }
        assert!(!unsupported_conflict_resolution(&anyhow::anyhow!(
            "missing resolution parent"
        )));
        assert!(!unsupported_conflict_resolution(&anyhow::anyhow!(
            "expired conflict"
        )));
        Ok(())
    }
    #[test]
    fn overview_scopes_failures_counts_and_last_success() -> Result<()> {
        let (_root, p) = test_partition()?;
        set(&p, "byos_history_destination", &json!("one"))?;
        set(&p, "byos_history_root:one", &json!("one"))?;
        set(&p, "byos_history_root:two", &json!("two"))?;
        set(&p, "byos", &json!({"connected":true}))?;
        assert!(get_sync_overview(&p)?["latestAttempt"].is_null());
        Journal::open(&p.db)?;
        p.db.execute_batch(
            "INSERT INTO journal_ops(id,hash,entity,data,live)
             VALUES('pending','h1','e1','{\"table\":\"marks\"}',1);
             INSERT INTO journal_publications VALUES('pending');
             INSERT INTO journal_delivered VALUES('two','pending');",
        )?;
        let failed = attempts::record_start(&p, "one", "webdav", "manual")?;
        let failure = classify_failure(&anyhow::anyhow!("journal gap"), "one", "webdav", "journal");
        attempts::finalize_attempt(&p, &failed, attempts::AttemptUpdate::failure(&failure))?;
        let success = attempts::record_start(&p, "one", "webdav", "manual")?;
        attempts::finalize_attempt(&p, &success, attempts::AttemptUpdate::success())?;
        let overview = get_sync_overview(&p)?;
        assert_eq!(overview["pendingOperations"], 1);
        assert_eq!(overview["pendingKnown"], true);
        assert_eq!(overview["pendingCount"], 1);
        assert_eq!(overview["latestAttempt"]["attemptId"], success);
        assert_eq!(overview["latestFailure"]["attemptId"], failed);
        assert_eq!(overview["latestFailure"]["code"], "journal_gap");
        assert!(overview["lastSyncAt"].is_string());
        set(&p, "byos_history_destination", &json!("two"))?;
        assert_eq!(list_attempts(&p)?, json!([]));
        let overview = get_sync_overview(&p)?;
        assert_eq!(overview["pendingOperations"], 0);
        assert!(overview["latestFailure"].is_null());
        assert!(overview["lastSyncAt"].is_null());
        Ok(())
    }

    #[test]
    fn clearing_terminal_history_preserves_active_and_other_destinations() -> Result<()> {
        let (_root, p) = test_partition()?;
        set(&p, "byos_history_destination", &json!("one"))?;
        for destination in ["one", "two"] {
            let id = attempts::record_start(&p, destination, "webdav", "manual")?;
            attempts::finalize_attempt(&p, &id, attempts::AttemptUpdate::success())?;
        }
        let running = attempts::record_start(&p, "one", "webdav", "auto")?;
        clear_history(&p, &json!({"clearHistory":false, "clearAudit":true}))?;
        assert_eq!(list_attempts(&p)?.as_array().unwrap().len(), 2);
        clear_history(&p, &json!({}))?;
        let entries = list_attempts(&p)?;
        assert_eq!(entries.as_array().unwrap().len(), 1);
        assert_eq!(entries[0]["attemptId"], running);
        assert_eq!(attempts::list_attempts(&p, Some("two"), 30)?.len(), 1);
        Ok(())
    }

    #[test]
    fn failures_are_specific_and_never_echo_details() {
        let mut messages = HashSet::new();
        for (cause, code) in [
            ("journal gap", "journal_gap"),
            ("immutable segment", "journal_collision"),
            ("operation too large", "operation_too_large"),
            ("invalid portable typography", "typography_invalid"),
            ("database is locked", "database_busy"),
            ("no such table: journal_ops", "database_schema"),
            ("invalid original manifest", "original_manifest_invalid"),
            ("original digest mismatch", "original_integrity"),
            ("multiple unmarked PowlShaw folders", "root_ambiguous"),
            ("missing app folder", "root_missing"),
            ("insufficient_scope", "scope_insufficient"),
            ("auth expired", "auth_expired"),
            ("refresh unavailable", "refresh_unavailable"),
            ("storageQuotaExceeded", "quota_exceeded"),
        ] {
            let error = anyhow::anyhow!("{cause}").context("<REDACTED>");
            let failure = classify_failure(&error, "<REDACTED>", "gdrive", "journal");
            let summary = sanitize_error_summary(&error);
            assert_eq!(failure["version"], 1);
            assert_eq!(failure["code"], code);
            assert_eq!(failure["message"], summary);
            assert_ne!(summary, "同步失败");
            assert!(messages.insert(summary));
            assert!(!failure.to_string().contains("<REDACTED>"));
        }
        let error = anyhow::anyhow!("cloud HTTP 429 Too Many Requests").context("Retry-After: 20");
        let failure = classify_failure(&error, "", "<REDACTED>", "<REDACTED>");
        assert_eq!(failure["httpStatus"], 429);
        assert_eq!(failure["retryAfterSeconds"], 20);
        assert_eq!(failure["retryable"], true);
        assert!(!failure.to_string().contains("<REDACTED>"));
        assert!(http_status(&anyhow::anyhow!("chunk-4012")).is_none());
        let malformed = serde_json::from_str::<V>("{").map_err(anyhow::Error::from);
        let error = original_result(malformed).unwrap_err();
        assert_eq!(
            classify_failure(&error, "", "s3", "originals")["code"],
            "original_manifest_invalid"
        );
        let error = anyhow::anyhow!("cloud HTTP 404");
        assert_eq!(
            classify_failure(&error, "", "onedrive", "root")["code"],
            "root_missing"
        );
    }

    #[test]
    fn authorization_and_endpoint_reachability_are_independent() {
        for (status, auth) in [(401, "expired"), (403, "forbidden"), (200, "authorized")] {
            let segment = json!({"status":status});
            assert!(endpoint_reachable(&segment));
            assert_eq!(auth_state(&segment, false), auth);
            assert_eq!(auth_state(&segment, true), "unconfigured");
        }
        for segment in [json!({"status":407}), json!({"status":null})] {
            assert!(!endpoint_reachable(&segment));
            assert_eq!(auth_state(&segment, false), "unknown");
        }
    }

    #[test]
    fn disposable_probe_removes_only_its_own_object() -> Result<()> {
        let key = "vault/journals/a/1.ndjson";
        let cloud = MemoryCloud::new([(key.into(), vec![1])]);
        probe_journal(&cloud)?;
        disposable_write(&cloud)?;
        assert_eq!(cloud.list("vault/")?, [key]);
        assert_eq!(cloud.get(key)?, [1]);
        Ok(())
    }

    #[test]
    fn history_is_newest_first_and_capped() -> Result<()> {
        let (_root, partition) = test_partition()?;
        for index in 0..31 {
            append_history(
                &partition,
                SyncHistoryEntry {
                    id: format!("entry-{index}"),
                    started_at: "2026-01-01T00:00:00Z".into(),
                    finished_at: "2026-01-01T00:00:01Z".into(),
                    duration_ms: 1,
                    trigger: "manual".into(),
                    outcome: "success".into(),
                    uploaded_books: 0,
                    downloaded_books: 0,
                    bytes_transferred: 0,
                    conflicts_count: 0,
                    omitted_count: 0,
                    error_summary: None,
                },
            )?;
        }
        let history = list_history(&partition)?;
        let entries = history["entries"].as_array().context("entries")?;
        assert_eq!(entries.len(), HISTORY_LIMIT);
        assert_eq!(entries[0]["id"], "entry-30");
        assert_eq!(entries[29]["id"], "entry-1");
        Ok(())
    }

    #[test]
    fn error_summaries_are_safe_and_classified() {
        let error = anyhow::anyhow!("request failed at <URL> token=<REDACTED> status 401");
        let summary = sanitize_error_summary(&error);
        assert_eq!(summary, "云端认证失败");
        assert!(!summary.contains("<URL>"));
        assert!(!summary.contains("<REDACTED>"));
        assert_eq!(sanitize_error_summary(&SyncCancelled.into()), "已取消同步");
    }

    #[test]
    fn lost_probe_acknowledgement_cleans_up_only_a_matching_object() {
        struct LostAck(MemoryCloud);
        impl Cloud for LostAck {
            fn list(&self, prefix: &str) -> Result<Vec<String>> {
                self.0.list(prefix)
            }
            fn get(&self, key: &str) -> Result<Vec<u8>> {
                self.0.get(key)
            }
            fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
                assert!(key.starts_with("vault/diagnostics/"));
                self.0.put_new(key, body)?;
                anyhow::bail!("connection reset")
            }
            fn delete(&self, key: &str) -> Result<()> {
                self.0.delete(key)
            }
        }
        let cloud = LostAck(MemoryCloud::new([]));
        let error = disposable_write(&cloud).unwrap_err();
        assert_eq!(sanitize_error_summary(&error), "云盘连接已重置");
        assert!(cloud.list("vault/").unwrap().is_empty());
    }

    struct MemoryCloud {
        objects: Mutex<BTreeMap<String, Vec<u8>>>,
    }

    impl MemoryCloud {
        fn new(objects: impl IntoIterator<Item = (String, Vec<u8>)>) -> Self {
            Self {
                objects: Mutex::new(objects.into_iter().collect()),
            }
        }
    }

    impl Cloud for MemoryCloud {
        fn list(&self, prefix: &str) -> Result<Vec<String>> {
            Ok(recover_lock(&self.objects)
                .keys()
                .filter(|key| key.starts_with(prefix))
                .cloned()
                .collect())
        }

        fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
            recover_lock(&self.objects).insert(key.into(), body.into());
            Ok(())
        }

        fn get(&self, key: &str) -> Result<Vec<u8>> {
            recover_lock(&self.objects)
                .get(key)
                .cloned()
                .ok_or(CloudObjectMissing.into())
        }

        fn delete(&self, key: &str) -> Result<()> {
            recover_lock(&self.objects).remove(key);
            Ok(())
        }
    }

    #[test]
    fn audit_enriches_books_and_prune_refreshes_snapshot() -> Result<()> {
        let (_root, partition) = test_partition()?;
        let known_hash = "a".repeat(64);
        let orphan_hash = "b".repeat(64);
        let cloud = MemoryCloud::new([
            (format!("vault/books/{known_hash}/0"), vec![1]),
            (format!("vault/books/{known_hash}/complete"), vec![]),
            (format!("vault/books/{orphan_hash}/0"), vec![2]),
            (
                format!("vault/assets/v1/dictionaries/{orphan_hash}/0"),
                vec![3],
            ),
            (format!("vault/assets/v1/fonts/{orphan_hash}/0"), vec![4]),
        ]);
        let books = [LocalBookSummary {
            book_id: "book-a".into(),
            title: "Example".into(),
            hash: known_hash,
        }];
        let control = SyncControl::default();

        let audit = audit_cloud(&partition, &cloud, &books, &control)?;
        assert_eq!(audit["bookCount"], 2);
        assert_eq!(audit["books"][0]["bookId"], "book-a");
        assert_eq!(audit["books"][0]["title"], "Example");
        assert_eq!(audit["books"][1]["isOrphan"], true);

        let result = prune_orphans(&partition, &cloud, &books, &control)?;
        assert_eq!(result["report"]["removedChunks"], 1);
        assert_eq!(
            cloud.get(&format!("vault/assets/v1/dictionaries/{orphan_hash}/0"))?,
            [3]
        );
        assert_eq!(
            cloud.get(&format!("vault/assets/v1/fonts/{orphan_hash}/0"))?,
            [4]
        );
        assert_eq!(result["audit"]["bookCount"], 1);
        assert!(
            cloud
                .list(&format!("vault/books/{orphan_hash}/"))?
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn batch_book_ids_validate_shape_uniqueness_and_action() -> Result<()> {
        let args = json!({"bookIds": ["book-a", "book-b"], "action": "exclude"});
        let (ids, action) = parse_batch_book_ids(&args)?;
        assert_eq!(ids, vec!["book-a".to_owned(), "book-b".to_owned()]);
        assert_eq!(action, "exclude");
        assert!(parse_batch_book_ids(&json!({"bookIds": [], "action": "include"})).is_err());
        assert!(
            parse_batch_book_ids(&json!({"bookIds": ["book-a", "book-a"], "action": "include"}))
                .is_err()
        );
        assert!(
            parse_batch_book_ids(&json!({"bookIds": ["book-a"], "action": "unknown"})).is_err()
        );
        Ok(())
    }

    #[test]
    fn accepted_cancel_seals_failure_before_attempt_and_history() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (_dir, p) = test_partition()?;
        let (tx, rx) = std::sync::mpsc::channel();
        let (mut job, control) = begin_sync_with_emitter(|_| {});
        job.terminal = Some(Box::new(move |value| {
            let _ = tx.send(value);
        }));
        let id = job.id.clone();
        let result = job.run(|| {
            ps_sync_byos::with_active_control(&control, || -> Result<V> {
                started()?;
                let attempt = begin_attempt(&p, "acct", "gdrive", "manual")?;
                assert_eq!(cancel_job(Some(&id))?["state"], "accepted");
                let error = committing(false).unwrap_err();
                assert!(error.is::<SyncCancelled>());
                let (cancelled, error) = seal_terminal_failure(error);
                assert!(cancelled);
                assert!(error.is::<SyncCancelled>());
                assert_eq!(cancel_job(Some(&id))?["state"], "already_finished");
                let failure = classify_failure(&error, "dest", "gdrive", "sync");
                let error = attempts::finalize_result::<()>(
                    &p,
                    &attempt,
                    attempts::AttemptUpdate::failure(&failure),
                    Err(error),
                )
                .unwrap_err();
                append_history_for_account(
                    &p,
                    "acct",
                    SyncHistoryEntry {
                        id: attempt.clone(),
                        started_at: now(),
                        finished_at: now(),
                        trigger: "manual".into(),
                        outcome: "cancelled".into(),
                        duration_ms: 0,
                        uploaded_books: 0,
                        downloaded_books: 0,
                        bytes_transferred: 0,
                        conflicts_count: 0,
                        omitted_count: 0,
                        error_summary: Some(sanitize_error_summary(&error)),
                    },
                )?;
                Err(error)
            })
        });
        assert!(result.unwrap_err().is::<SyncCancelled>());
        assert_eq!(
            attempts::list_attempts(&p, Some("acct"), 1)?[0]["outcome"],
            "cancelled"
        );
        assert_eq!(list_history(&p)?["entries"][0]["outcome"], "cancelled");
        assert_eq!(rx.try_recv()?["phase"], "cancelled");
        Ok(())
    }

    #[test]
    fn commit_edge_precedes_success_write_and_rejects_late_cancel() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (_dir, p) = test_partition()?;
        let (tx, rx) = std::sync::mpsc::channel();
        let (mut job, control) = begin_sync_with_emitter(|_| {});
        job.terminal = Some(Box::new(move |value| {
            let _ = tx.send(value);
        }));
        let id = job.id.clone();
        let result = job.run(|| {
            ps_sync_byos::with_active_control(&control, || -> Result<V> {
                started()?;
                let attempt = begin_attempt(&p, "acct", "gdrive", "manual")?;
                committing(false)?;
                assert_eq!(cancel_job(Some(&id))?["state"], "committing");
                attempts::finalize_result::<()>(
                    &p,
                    &attempt,
                    attempts::AttemptUpdate::success(),
                    Ok(()),
                )?;
                append_history_for_account(
                    &p,
                    "acct",
                    SyncHistoryEntry {
                        id: attempt.clone(),
                        started_at: now(),
                        finished_at: now(),
                        trigger: "manual".into(),
                        outcome: "success".into(),
                        duration_ms: 0,
                        uploaded_books: 0,
                        downloaded_books: 0,
                        bytes_transferred: 0,
                        conflicts_count: 0,
                        omitted_count: 0,
                        error_summary: None,
                    },
                )?;
                Ok(json!({}))
            })
        });
        assert!(result.is_ok());
        assert_eq!(
            attempts::list_attempts(&p, Some("acct"), 1)?[0]["outcome"],
            "success"
        );
        assert_eq!(list_history(&p)?["entries"][0]["outcome"], "success");
        assert_eq!(rx.try_recv()?["phase"], "completed");
        assert_eq!(cancel_job(Some(&id))?["state"], "already_finished");
        Ok(())
    }

    #[test]
    fn seal_terminal_failure_preserves_app_lock_over_accepted_cancel() -> Result<()> {
        let _lock = recover_lock(&SYNC_TEST_LOCK);
        let (job, control) = begin_sync_with_emitter(|_| {});
        let id = job.id.clone();
        let result = job.run(|| {
            ps_sync_byos::with_active_control(&control, || -> Result<V> {
                started()?;
                assert_eq!(cancel_job(Some(&id))?["state"], "accepted");
                let (cancelled, error) = seal_terminal_failure(crate::privacy::Locked.into());
                assert!(!cancelled && error.is::<crate::privacy::Locked>());
                assert_eq!(cancel_job(Some(&id))?["state"], "already_finished");
                Err(error)
            })
        });
        assert!(result.unwrap_err().is::<crate::privacy::Locked>());
        Ok(())
    }
}
