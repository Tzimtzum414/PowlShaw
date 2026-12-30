use crate::commands::{get, id, now, set};
use anyhow::{Context, Result, ensure};
use ps_sync_byos::{
    Cloud, CloudObjectMissing, Journal, NetworkConfig, ProxyMode, SyncCancelled, SyncControl,
    SyncPhase, SyncProgressUpdate,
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

pub fn started() -> Result<()> {
    progress_edge(None)
}
pub fn committing(partial: bool) -> Result<()> {
    progress_edge(Some(partial))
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
static WIFI: AtomicBool = AtomicBool::new(!cfg!(any(target_os = "android", target_os = "ios")));
pub fn network_changed(p: &ps_db::Partition, a: &V) -> Result<V> {
    let raw_type = a["networkType"].as_str().unwrap_or("unknown");
    let metered = a["metered"].as_bool().unwrap_or_else(|| {
        if cfg!(any(target_os = "android", target_os = "ios")) {
            !matches!(raw_type, "wifi" | "ethernet")
        } else {
            raw_type == "cellular"
        }
    });
    WIFI.store(!metered && raw_type != "offline", Ordering::Release);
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
    } else {
        let existing = ps_sync_byos::current_system_network_snapshot();
        if existing.source != "none" && cfg!(any(target_os = "android", target_os = "ios")) {
            WIFI.store(
                !existing.metered && existing.network_type != "offline",
                Ordering::Release,
            );
        }
    }
    load_and_apply_network_prefs(p);
    let snapshot = ps_sync_byos::current_system_network_snapshot();
    Ok(json!({ "rebuilt": true, "systemNetwork": snapshot }))
}
pub fn allow_originals(p: &ps_db::Partition, a: &V) -> Result<bool> {
    if a["automatic"] != true
        && !matches!(
            a["trigger"].as_str(),
            Some("auto_launch" | "auto_debounced")
        )
    {
        return Ok(true);
    }
    if get_network_prefs(p)?["mobileDataOriginals"] == true {
        return Ok(true);
    }
    if let Some(net) = a["networkType"].as_str() {
        if matches!(net, "wifi" | "ethernet") {
            return Ok(true);
        }
        if net == "cellular" {
            return Ok(false);
        }
        // On desktop OSes, navigator.connection?.type is frequently "unknown".
        // Treat desktop online networks as unmetered unless explicitly cellular.
        if !cfg!(any(target_os = "android", target_os = "ios")) && net == "unknown" {
            return Ok(true);
        }
    }
    Ok(WIFI.load(Ordering::Acquire))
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
pub fn diagnose(c: &crate::commands::Client, provider: &str) -> Result<V> {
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
    let mut anonymous = true;
    if let Ok(config) = super::stored_config(&c.vault)
        && config["provider"] == provider
        && let Some(token) = super::nonempty(&config, "accessToken")
    {
        direct = direct.bearer_auth(token);
        anonymous = false;
    }
    let cloud_route = match ps_sync_byos::default_network_config().proxy_mode {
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
        Ok(json!({
            "provider": provider,
            "systemNetwork": snapshot,
            "effectiveSystemProxy": effective_proxy,
            "relay": relay,
            "cloud": cloud,
        }))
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

pub fn sanitize_error_summary(error: &anyhow::Error) -> String {
    if error.is::<SyncCancelled>() {
        return "已取消同步".into();
    }
    if error.is::<CloudObjectMissing>() {
        return "云端文件缺失".into();
    }

    let detail = error
        .chain()
        .map(|cause| cause.to_string().to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    if detail.contains("407") || detail.contains("proxy") {
        "代理连接失败，请检查代理设置".into()
    } else if ["tls", "ssl", "certificate", "unknownissuer"]
        .iter()
        .any(|term| detail.contains(term))
    {
        "安全连接失败，请检查代理或系统时间".into()
    } else if detail.contains("dns") || detail.contains("resolve") || detail.contains("enotfound") {
        "无法解析云盘域名，请检查网络或代理".into()
    } else if detail.contains("401") || detail.contains("unauthorized") {
        "云端认证失败".into()
    } else if detail.contains("403") || detail.contains("forbidden") {
        "云端权限不足".into()
    } else if detail.contains("429")
        || detail.contains("too many requests")
        || detail.contains("rate limit")
    {
        "云端请求过于频繁".into()
    } else if detail.contains("timeout") || detail.contains("timed out") {
        "云端请求超时".into()
    } else if detail.contains("reset") || detail.contains("10054") {
        "云盘连接已重置".into()
    } else if detail.contains("offline") || detail.contains("unreachable") {
        "网络已离线".into()
    } else if detail.contains("network")
        || detail.contains("connection")
        || detail.contains("broken pipe")
    {
        "网络连接失败".into()
    } else if detail.contains("409") || detail.contains("conflict") {
        "云端数据冲突".into()
    } else if detail.contains("500")
        || detail.contains("502")
        || detail.contains("503")
        || detail.contains("504")
        || detail.contains("service unavailable")
    {
        "云端服务暂时不可用".into()
    } else {
        "同步失败".into()
    }
}

fn target_key(p: &ps_db::Partition, key: &str) -> Result<String> {
    let target = get(p, "byos_history_destination", V::Null)?;
    Ok(format!(
        "{key}:{}",
        target.as_str().unwrap_or("unconfigured")
    ))
}
pub fn clear_history(p: &ps_db::Partition, a: &V) -> Result<V> {
    let tx = p.db.unchecked_transaction()?;
    for (key, clear) in [
        (HISTORY_KEY, a["clearHistory"] != false),
        (AUDIT_KEY, a["clearAudit"] == true),
    ] {
        if clear {
            tx.execute(
                "DELETE FROM client_settings WHERE key=?",
                [target_key(p, key)?],
            )?;
        }
    }
    tx.commit()?;
    list_history(p)
}
pub fn append_history(p: &ps_db::Partition, mut entry: SyncHistoryEntry) -> Result<()> {
    // Failure history is written before the worker returns to ActiveSyncGuard.
    // Decide the race against cancel here, before any SQLite wait.
    if matches!(entry.outcome.as_str(), "error" | "cancelled")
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
    let tx = p.db.unchecked_transaction()?;
    let existing = tx
        .query_row(
            "SELECT value FROM client_settings WHERE key=?",
            [target_key(p, HISTORY_KEY)?],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let mut entries: Vec<SyncHistoryEntry> = existing
        .map(|value| serde_json::from_str(&value))
        .transpose()?
        .unwrap_or_default();
    entries.insert(0, entry);
    entries.truncate(HISTORY_LIMIT);
    tx.execute(
        "INSERT OR REPLACE INTO client_settings VALUES(?,?)",
        params![
            target_key(p, HISTORY_KEY)?,
            serde_json::to_string(&entries)?
        ],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn list_history(p: &ps_db::Partition) -> Result<V> {
    let entries: Vec<SyncHistoryEntry> =
        serde_json::from_value(get(p, &target_key(p, HISTORY_KEY)?, json!([]))?)?;
    let last_audit = get(p, &target_key(p, AUDIT_KEY)?, V::Null)?;
    Ok(json!({ "entries": entries, "lastAudit": last_audit }))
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
    let report = originals::audit_cloud_storage(remote, &known_hashes, control)?;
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
    remote: &impl Cloud,
    known_books: &[LocalBookSummary],
    control: &SyncControl,
) -> Result<V> {
    let started_at = now();
    let started = Instant::now();
    let known_hashes = known_hashes(known_books);
    let report = originals::prune_cloud_orphans(remote, &known_hashes, control)?;
    let bytes_transferred = report.freed_estimated_bytes;
    let audit = audit_cloud(p, remote, known_books, control)?;
    let finished_at = now();
    append_history(
        p,
        SyncHistoryEntry {
            id: id(),
            started_at,
            finished_at,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            trigger: "prune".into(),
            outcome: "success".into(),
            uploaded_books: 0,
            downloaded_books: 0,
            bytes_transferred,
            conflicts_count: 0,
            omitted_count: 0,
            error_summary: None,
        },
    )?;
    Ok(json!({ "report": report, "audit": audit }))
}

pub struct BookTransferInfo<'a> {
    pub book_id: &'a str,
    pub title: &'a str,
    pub hash: &'a str,
    pub size: usize,
    pub concurrency: usize,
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
    originals::upload_versioned(remote, source, &existing_keys, &params)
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
    originals::download_versioned(remote, dest, &params)
}

pub fn resolve_all_conflicts(p: &ps_db::Partition, resolution: &str) -> Result<usize> {
    ensure!(
        matches!(resolution, "keep_both" | "keep_local" | "keep_remote"),
        "invalid conflict resolution"
    );
    let journal = Journal::open(&p.db)?;
    let conflicts = journal.pending_conflicts()?;
    let mut resolved = 0;
    for item in conflicts {
        match resolution {
            "keep_both" => journal.keep_both(&item.id)?,
            "keep_local" | "keep_remote" => {
                if journal
                    .resolve_mark(&item.id, resolution == "keep_remote")
                    .is_err()
                {
                    journal.keep_both(&item.id)?;
                }
            }
            _ => unreachable!(),
        }
        resolved += 1;
    }
    Ok(resolved)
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
        #[cfg(any(target_os = "android", target_os = "ios"))]
        assert!(!allow_originals(
            &p,
            &json!({"networkType":"unknown","trigger":"auto_debounced"})
        )?);
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        assert!(allow_originals(
            &p,
            &json!({"networkType":"unknown","trigger":"auto_debounced"})
        )?);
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
}
