use crate::{commands::*, native, reader};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ps_api_client::{ApiClient, HttpFailure};
use ps_keystore::KeyStore;
use ps_sync_byos::{
    Cloud, CloudBackend, CloudObjectMissing, Credentials, DestinationKind, GoogleDriveRemote,
    Journal, MAX_BACKUP_EXPANDED, MAX_BACKUP_INPUT, MAX_BACKUP_RATIO, MAX_SEGMENT, Remote, Segment,
    SyncCancelled, SyncControl, SyncPhase, SyncProgressUpdate,
    extensions::{self, ExtensionPolicy},
};
pub(crate) mod attempts;
mod key_envelopes;
pub(crate) mod management;

use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const PKCE_KEY: &str = "byos_gdrive_pkce";
const CONFIG_KEY: &str = "byos_config";
const AUTH_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ByosGdriveAuthStart {
    started: bool,
    nonce: String,
    expires_at_ms: i64,
}

fn invalid_state() -> crate::remote::ApiError {
    crate::remote::ApiError("gdrive_invalid_state".into())
}

struct Attempt {
    nonce: String,
    expires_at_ms: i64,
    callback: Option<String>,
}

// The verifier is single-use, but its nonce must remain cancellable while the
// exchange is in flight. Never hold this lock across a network operation.
#[derive(Default)]
pub(crate) struct DriveAuth {
    generation: AtomicU64,
    attempt: Mutex<Option<Attempt>>,
}

impl DriveAuth {
    fn attempt(&self) -> Result<std::sync::MutexGuard<'_, Option<Attempt>>> {
        self.attempt.lock().map_err(|_| invalid_state().into())
    }

    pub(crate) fn before_lock(&self, name: &str, args: &V) -> Result<Option<u64>> {
        let nonce = match name {
            "byos_gdrive_start_auth"
            | "byos_onedrive_auth_start"
            | "byos_configure"
            | "byos_disconnect" => None,
            "byos_gdrive_cancel_auth" | "byos_onedrive_auth_cancel" => {
                Some(nonempty(args, "nonce").ok_or_else(invalid_state)?)
            }
            _ => return Ok(None),
        };
        self.invalidate(nonce)
    }

    fn invalidate(&self, nonce: Option<&str>) -> Result<Option<u64>> {
        let mut attempt = self.attempt()?;
        if nonce.is_some_and(|n| !attempt.as_ref().is_some_and(|a| a.nonce == n)) {
            return Ok(None);
        }
        *attempt = None;
        Ok(Some(self.generation.fetch_add(1, Ordering::AcqRel) + 1))
    }

    pub(crate) fn check(&self, generation: u64) -> Result<()> {
        ensure!(
            self.generation.load(Ordering::Acquire) == generation,
            invalid_state()
        );
        Ok(())
    }

    fn begin(&self, generation: u64, nonce: &str, expires_at_ms: i64) -> Result<()> {
        let mut attempt = self.attempt()?;
        self.check(generation)?;
        *attempt = Some(Attempt {
            nonce: nonce.to_owned(),
            expires_at_ms,
            callback: None,
        });
        Ok(())
    }

    fn resume(&self, nonce: &str, expires_at_ms: i64) -> Result<bool> {
        let mut attempt = self.attempt()?;
        if self.generation.load(Ordering::Acquire) == 0 && attempt.is_none() {
            *attempt = Some(Attempt {
                nonce: nonce.to_owned(),
                expires_at_ms,
                callback: None,
            });
            return Ok(true);
        }
        ensure!(
            attempt
                .as_ref()
                .is_some_and(|a| a.nonce == nonce && a.expires_at_ms == expires_at_ms),
            invalid_state()
        );
        Ok(false)
    }

    fn exchange(
        &self,
        nonce: &str,
        expires_at_ms: i64,
        consume: impl FnOnce() -> Result<bool>,
    ) -> Result<u64> {
        let mut attempt = self.attempt()?;
        // Do not publish a cold attempt until the conditional delete wins.
        ensure!(
            match attempt.as_ref() {
                Some(active) => active.nonce == nonce && active.expires_at_ms == expires_at_ms,
                None => self.generation.load(Ordering::Acquire) == 0,
            },
            invalid_state()
        );
        ensure!(consume()?, invalid_state());
        *attempt = Some(Attempt {
            nonce: nonce.to_owned(),
            expires_at_ms,
            callback: None,
        });
        // Retire the listener as soon as the verifier is consumed, while the
        // same nonce can still cancel the exchange.
        Ok(self.generation.fetch_add(1, Ordering::AcqRel) + 1)
    }

    fn commit(&self, generation: u64, persist: impl FnOnce() -> Result<()>) -> Result<()> {
        let mut attempt = self.attempt()?;
        self.check(generation)?;
        let active = attempt.take().ok_or_else(invalid_state)?;
        ensure!(now_ms() < active.expires_at_ms, invalid_state());
        persist()
    }

    #[cfg(desktop)]
    fn cache_callback(&self, generation: u64, url: &str) -> Result<()> {
        let mut attempt = self.attempt()?;
        self.check(generation)?;
        attempt.as_mut().ok_or_else(invalid_state)?.callback = Some(url.to_owned());
        Ok(())
    }

    fn take_callback(&self, nonce: &str) -> Result<Option<String>> {
        Ok(self
            .attempt()?
            .as_mut()
            .filter(|a| a.nonce == nonce)
            .and_then(|a| a.callback.take()))
    }

    pub(crate) fn accepts_callback(&self, nonce: &str) -> bool {
        self.attempt().is_ok_and(|attempt| match attempt.as_ref() {
            Some(a) => a.nonce == nonce && now_ms() < a.expires_at_ms,
            None => self.generation.load(Ordering::Acquire) == 0,
        })
    }
}

fn now_ms() -> i64 {
    (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn valid_result(value: &str) -> bool {
    (1..=2048).contains(&value.len())
        && !value
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\u{fffd}')
}

fn valid_nonce(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
}

// The existing IPC carries only a nonce. Give direct callbacks a disjoint
// namespace (':' is illegal in relay nonces), including the exact redirect.
// The persisted nonce stays the wire state, including across upgrades.
fn direct_nonce(target: &str, state: &str) -> Result<String> {
    ensure!(valid_nonce(state), invalid_state());
    let destination = if target == "com.powlshaw.app://oauth/onedrive" {
        "mobile".to_owned()
    } else {
        let port = reqwest::Url::parse(target)
            .ok()
            .and_then(|url| url.port())
            .filter(|port| *port >= 1024)
            .ok_or_else(invalid_state)?;
        ensure!(
            target == format!("http://127.0.0.1:{port}/oauth/onedrive"),
            invalid_state()
        );
        port.to_string()
    };
    Ok(format!("direct_pkce:{destination}:{state}"))
}

pub(crate) fn wire_nonce(nonce: &str) -> &str {
    nonce.rsplit(':').next().unwrap_or(nonce)
}

pub(crate) fn pending_nonce(record: &V) -> Result<String> {
    let nonce = nonempty(record, "nonce").ok_or_else(invalid_state)?;
    let provider = record.get("provider").map_or(Some("gdrive"), V::as_str);
    let mode = record.get("authMode").map_or(Some("relay"), V::as_str);
    match (provider, mode) {
        (Some("onedrive"), Some("direct_pkce")) => {
            ps_sync_byos::validate_uuid_client_id(
                nonempty(record, "customClientId").ok_or_else(invalid_state)?,
            )
            .map_err(|_| invalid_state())?;
            direct_nonce(
                nonempty(record, "returnTo").ok_or_else(invalid_state)?,
                nonce,
            )
        }
        (Some("onedrive" | "gdrive"), Some("relay"))
            if record["customClientId"].is_null() && !nonce.contains(':') =>
        {
            Ok(nonce.to_owned())
        }
        _ => Err(invalid_state().into()),
    }
}

pub(crate) fn callback_result(url: &reqwest::Url) -> Result<(String, bool)> {
    ensure!(url.fragment().is_none());
    let query = url.query().context("callback query")?;
    ensure!(query.split('%').skip(1).all(|part| {
        part.as_bytes()
            .get(..2)
            .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    }));
    let mut nonce = None;
    let mut success = None;
    let mut session = false;
    let mut description = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "nonce" if nonce.is_none() && valid_nonce(&value) => {
                nonce = Some(value.into_owned());
            }
            "state" if nonce.is_none() => {
                nonce = Some(direct_nonce(
                    url.as_str().split_once('?').context("callback target")?.0,
                    &value,
                )?);
            }
            "session_state" if !session && valid_result(&value) => session = true,
            "error_description" if !description && (1..=4096).contains(&value.len()) => {
                description = true;
            }
            "code" | "error" if success.is_none() && valid_result(&value) => {
                success = Some(key == "code");
            }
            _ => anyhow::bail!("invalid OAuth callback"),
        }
    }
    let nonce = nonce.context("missing nonce")?;
    let success = success.context("missing OAuth result")?;
    ensure!((!session && !description) || nonce.starts_with("direct_pkce:"));
    ensure!(!description || !success);
    Ok((nonce, success))
}

#[cfg(desktop)]
mod callback {
    use super::*;
    use std::{
        io::ErrorKind,
        net::{TcpListener, TcpStream},
        thread,
        time::Instant,
    };
    use tauri::Emitter;

    pub(super) fn unavailable() -> crate::remote::ApiError {
        crate::remote::ApiError("gdrive_unavailable".into())
    }

    pub(super) fn parse(line: &str, port: u16, nonce: &str) -> Result<(String, bool)> {
        ensure!(!line.chars().any(char::is_control));
        let mut parts = line.split(' ');
        ensure!(parts.next() == Some("GET"));
        let path = parts.next().context("callback path")?;
        ensure!(matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1")) && parts.next().is_none());
        ensure!(
            (path.starts_with("/oauth/gdrive?") || path.starts_with("/oauth/onedrive?"))
                && !path.contains('#')
        );
        let url = format!("http://127.0.0.1:{port}{path}");
        let parsed = reqwest::Url::parse(&url)?;
        let (received, success) = callback_result(&parsed)?;
        ensure!(received == nonce);
        Ok((url, success))
    }

    pub(super) fn read_request(
        stream: &mut impl Read,
        port: u16,
        nonce: &str,
        active: impl Fn() -> bool,
    ) -> Result<(String, bool)> {
        let read_deadline = Instant::now() + Duration::from_secs(2);
        let mut request = [0_u8; 32 << 10];
        let mut used = 0;
        loop {
            ensure!(active() && Instant::now() < read_deadline && used < request.len());
            match stream.read(&mut request[used..]) {
                Ok(0) => anyhow::bail!("incomplete request"),
                Ok(n) => {
                    let start = used.saturating_sub(3);
                    used += n;
                    if request[start..used].windows(4).any(|s| s == b"\r\n\r\n") {
                        break;
                    }
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(20))
                }
                Err(e) => return Err(e.into()),
            }
        }
        let (first, _) = std::str::from_utf8(&request[..used])?
            .split_once("\r\n")
            .context("request")?;
        parse(first, port, nonce)
    }

    fn respond(mut stream: TcpStream, success: bool) {
        let message = if success {
            "授权完成，请返回 PowlShaw。"
        } else {
            "授权未完成，请返回 PowlShaw。"
        };
        let body = format!(
            r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>PowlShaw · 云盘授权</title></head><body><main><h1>{message}</h1></main></body></html>"#
        );
        // A closed browser tab must not lose an already validated callback.
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'; frame-ancestors 'none'\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    }

    fn receive(
        listener: TcpListener,
        port: u16,
        nonce: &str,
        provider: &str,
        active: impl Fn() -> bool,
    ) -> Result<(TcpStream, String, bool)> {
        while active() {
            let mut stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(50));
                    continue;
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::Interrupted
                            | ErrorKind::ConnectionAborted
                            | ErrorKind::ConnectionReset
                    ) =>
                {
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            stream.set_nonblocking(true)?;
            // Browsers can preconnect, request a favicon, or close a socket early.
            let Ok((url, success)) = read_request(&mut stream, port, nonce, &active) else {
                continue;
            };
            ensure!(active());
            if !url.starts_with(&format!("http://127.0.0.1:{port}/oauth/{provider}?")) {
                continue;
            }
            return Ok((stream, url, success));
        }
        Err(invalid_state().into())
    }

    pub(super) fn failure_url(port: u16, provider: &str, nonce: &str, expired: bool) -> String {
        let code = if expired {
            "invalid_state"
        } else {
            "unavailable"
        };
        let key = if nonce.starts_with("direct_pkce:") {
            "state"
        } else {
            "nonce"
        };
        let value = wire_nonce(nonce);
        format!("http://127.0.0.1:{port}/oauth/{provider}?{key}={value}&error={provider}_{code}")
    }

    pub(super) fn listen(
        app: AppHandle,
        listener: TcpListener,
        nonce: String,
        generation: u64,
        deadline: Instant,
        provider: String,
    ) -> Result<()> {
        ensure!(valid_nonce(wire_nonce(&nonce)), invalid_state());
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        thread::Builder::new()
            .name("gdrive-callback".into())
            .spawn(move || {
                let state = app.state::<crate::State>();
                let auth = &state.drive_auth;
                let active = || Instant::now() < deadline && auth.check(generation).is_ok();
                let (url, response) = match receive(listener, port, &nonce, &provider, active) {
                    Ok((stream, url, success)) => (url, Some((stream, success))),
                    Err(_) => (
                        failure_url(port, &provider, &nonce, Instant::now() >= deadline),
                        None,
                    ),
                };
                // Cancellation or exchange retires this generation, including its errors.
                if auth.cache_callback(generation, &url).is_err() {
                    return;
                }
                if let Some((stream, success)) = response {
                    respond(stream, success);
                }
                if auth.check(generation).is_ok() {
                    // A missing webview can still take the cached outcome on focus.
                    let _ = app.emit_to("main", "ps-oauth-callback", json!({"url":url}));
                }
            })?;
        Ok(())
    }
}

// client_settings stores the original PKCE record as JSON. Compare both fields
// in SQLite, including for old records created before option snapshots existed.
fn delete_pending(p: &ps_db::Partition, nonce: &str, created: i64) -> Result<bool> {
    Ok(p.db.execute(
        "DELETE FROM client_settings WHERE key=?1
         AND json_extract(value,'$.nonce')=?2 AND json_extract(value,'$.createdAtMs')=?3",
        params![PKCE_KEY, nonce, created],
    )? == 1)
}

fn clear_pending(p: &ps_db::Partition) -> Result<()> {
    let state = get(p, PKCE_KEY, V::Null)?;
    if let (Some(nonce), Some(created)) = (nonempty(&state, "nonce"), state["createdAtMs"].as_i64())
    {
        // A simultaneous cancel may already have removed this same row.
        if !delete_pending(p, nonce, created)? {
            ensure!(get(p, PKCE_KEY, V::Null)?.is_null(), invalid_state());
        }
    }
    Ok(())
}

const POLICY_KEY: &str = "byos_sync_policy";
#[derive(serde::Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SyncPolicy {
    sync_reading_data: bool,
    sync_notes: bool,
    sync_preferences: bool,
    sync_book_files: bool,
    excluded_book_ids: std::collections::BTreeSet<String>,
    auto_sync_mode: String,
    sync_concurrency: u8,
    extensions: ExtensionPolicy,
}

impl Default for SyncPolicy {
    fn default() -> Self {
        Self {
            sync_reading_data: true,
            sync_notes: true,
            sync_preferences: true,
            sync_book_files: true,
            excluded_book_ids: Default::default(),
            auto_sync_mode: management::DEFAULT_AUTO_SYNC_MODE.to_owned(),
            sync_concurrency: management::DEFAULT_SYNC_CONCURRENCY,
            extensions: ExtensionPolicy::default(),
        }
    }
}

impl SyncPolicy {
    fn load(p: &ps_db::Partition) -> Result<Self> {
        let stored = get(p, POLICY_KEY, V::Null)?;
        if stored.is_null() {
            // Existing connections may have opted out before category controls existed.
            return Ok(Self {
                auto_sync_mode: if get(p, "byos", V::Null)?["autoSyncOnLaunch"] == false {
                    "off"
                } else {
                    management::DEFAULT_AUTO_SYNC_MODE
                }
                .to_owned(),
                sync_book_files: get(p, "byos", V::Null)?["syncBookFiles"]
                    .as_bool()
                    .unwrap_or(true),
                extensions: crate::commands::load_extension_policy(p).unwrap_or_default(),
                ..Self::default()
            });
        }
        let mut policy: Self = serde_json::from_value(stored)?;
        policy.extensions = crate::commands::load_extension_policy(p).unwrap_or_default();
        Ok(policy)
    }

    fn tables(&self) -> Vec<&'static str> {
        ps_sync_byos::TABLES
            .iter()
            .copied()
            .filter(|table| match *table {
                "marks" | "bookmarks" | "book_settings" => self.sync_notes,
                "preferences" => self.sync_preferences,
                _ => self.sync_reading_data,
            })
            .collect()
    }

    fn project(&self, status: &mut V) {
        status["syncPolicy"] = json!(self);
        status["syncBookFiles"] = json!(self.sync_book_files);
        status["autoSyncOnLaunch"] = json!(self.auto_sync_mode != "off");
    }
}

fn update_policy(p: &ps_db::Partition, mut status: V, input: &V) -> Result<V> {
    let mut policy = json!(SyncPolicy::load(p)?);
    let mut legacy_auto_sync: Option<bool> = None;
    for (key, value) in input.as_object().context("policy")? {
        if key == "autoSyncOnLaunch" {
            legacy_auto_sync = Some(value.as_bool().context("autoSyncOnLaunch")?);
        } else if key == "restoreBookId" {
            ensure!(value.as_str().is_some_and(|id| !id.trim().is_empty()));
        } else if key == "extensions" {
            anyhow::bail!("invalid policy field");
        } else if policy.get(key).is_some() {
            policy[key] = value.clone();
        } else {
            anyhow::bail!("invalid policy field");
        }
    }
    let mut policy: SyncPolicy = serde_json::from_value(policy)?;
    if input.get("autoSyncMode").is_some() {
        policy.auto_sync_mode =
            management::validate_auto_sync_mode(&policy.auto_sync_mode)?.to_owned();
    } else if let Some(enabled) = legacy_auto_sync {
        // Legacy boolean only turns auto-sync off or re-enables the previous
        // launch/smart choice; it never overwrites an explicit three-way mode.
        if !enabled {
            policy.auto_sync_mode = "off".into();
        } else if policy.auto_sync_mode == "off" {
            policy.auto_sync_mode = management::DEFAULT_AUTO_SYNC_MODE.to_owned();
        }
    } else {
        policy.auto_sync_mode =
            management::validate_auto_sync_mode(&policy.auto_sync_mode)?.to_owned();
    }
    policy.sync_concurrency = management::clamp_concurrency(u64::from(policy.sync_concurrency));
    ensure!(
        policy
            .excluded_book_ids
            .iter()
            .all(|s| !s.trim().is_empty())
    );
    let tx = p.db.unchecked_transaction()?;
    if input.get("excludedBookIds").is_some() || input.get("restoreBookId").is_some() {
        deletions::apply_policy(p, &mut policy, input)?;
    }
    policy.project(&mut status);
    if !policy.sync_book_files {
        Omissions::default().report(&mut status);
    } else if let Some(items) = status["omittedBooks"].as_array() {
        let mut omissions = Omissions::default();
        for item in items {
            if !policy.excluded_book_ids.contains(text(item, "bookId")?) {
                omissions.books.push(item.clone());
            }
        }
        omissions.report(&mut status);
    }
    set(p, POLICY_KEY, &status["syncPolicy"])?;
    set(p, "byos", &status)?;
    tx.commit()?;
    Ok(status)
}

fn sync_options(input: &V) -> V {
    let mode = input["autoSyncMode"]
        .as_str()
        .or_else(|| input["syncPolicy"]["autoSyncMode"].as_str())
        .map(str::to_owned);
    let enabled = mode
        .as_deref()
        .map(|m| m != "off")
        .unwrap_or_else(|| input["autoSyncOnLaunch"].as_bool().unwrap_or(true));
    let mut options = json!({
        "syncBookFiles": input["syncBookFiles"].as_bool().unwrap_or(true),
        "autoSyncOnLaunch": enabled,
    });
    if let Some(mode) = mode {
        options["autoSyncMode"] = json!(mode);
    }
    options
}

fn drive_start_error(error: anyhow::Error) -> anyhow::Error {
    // The shared decoder uses internal_error for a 503 without a public code.
    if error.downcast_ref::<HttpFailure>().is_some_and(|failure| {
        failure.status == reqwest::StatusCode::SERVICE_UNAVAILABLE
            && failure.code == "internal_error"
    }) {
        return crate::remote::ApiError("gdrive_not_configured".into()).into();
    }
    error
}

pub(crate) fn start_auth(
    c: &Client,
    app: &AppHandle,
    generation: u64,
    provider: &str,
    args: &V,
) -> Result<V> {
    let state = app.state::<crate::State>();
    let auth = &state.drive_auth;
    let options = configure_options(&load_status(&c.personal, &c.vault)?, args)?;
    let custom_client_id = args["customClientId"].as_str();
    auth.check(generation)?;
    clear_pending(&c.personal)?;
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let nonce = Uuid::new_v4().simple().to_string();
    #[cfg(desktop)]
    let listener =
        std::net::TcpListener::bind("127.0.0.1:0").map_err(|_| callback::unavailable())?;
    #[cfg(desktop)]
    let return_to = format!(
        "http://127.0.0.1:{}/oauth/{provider}",
        listener
            .local_addr()
            .map_err(|_| callback::unavailable())?
            .port()
    );
    #[cfg(mobile)]
    let return_to = format!("com.powlshaw.app://oauth/{provider}");
    let custom_cid = match (
        provider,
        custom_client_id.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        ("onedrive", Some(cid)) => Some(
            ps_sync_byos::validate_uuid_client_id(cid)
                .map_err(|_| crate::remote::ApiError("invalid_input".into()))?,
        ),
        (_, Some(_)) => return Err(crate::remote::ApiError("invalid_input".into()).into()),
        (_, None) => None,
    };
    let api = c.api()?;
    let created = now_ms();
    let expires_at_ms = created + AUTH_TIMEOUT.as_millis() as i64;
    #[cfg(desktop)]
    let deadline = std::time::Instant::now() + AUTH_TIMEOUT;
    let mut pending_record = json!({
        "verifier": verifier, "nonce": nonce, "returnTo": return_to, "createdAtMs": created,
        "options": options, "provider": provider, "relayOrigin": api.base_url(),
        "authMode": if custom_cid.is_some() { "direct_pkce" } else { "relay" },
    });
    if let Some(cid) = &custom_cid {
        pending_record["customClientId"] = json!(cid);
    }
    let attempt_nonce = pending_nonce(&pending_record)?;
    set(&c.personal, PKCE_KEY, &pending_record)?;
    let started = (|| -> Result<V> {
        auth.begin(generation, &attempt_nonce, expires_at_ms)?;
        let auth_url = if let Some(cid) = &custom_cid {
            let mut url = reqwest::Url::parse(
                "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            )?;
            url.query_pairs_mut()
                .append_pair("client_id", cid)
                .append_pair("redirect_uri", &return_to)
                .append_pair("response_type", "code")
                .append_pair("response_mode", "query")
                .append_pair(
                    "scope",
                    "Files.ReadWrite.AppFolder offline_access User.Read",
                )
                .append_pair("prompt", "select_account")
                .append_pair("code_challenge", &challenge)
                .append_pair("code_challenge_method", "S256")
                .append_pair("state", &nonce);
            url.into()
        } else {
            let req = api
                .request("GET", &format!("/api/mobile/byos/{provider}/start"))?
                .query(&[
                    ("mode", "json"),
                    ("code_challenge", &challenge),
                    ("nonce", &nonce),
                    ("return_to", &return_to),
                ]);
            let (reply, _) = api
                .send_with_auto_fallback(req, true)
                .map_err(drive_start_error)?;
            let data = crate::remote::response(reply).map_err(drive_start_error)?;
            text(&data, "authUrl")?.to_owned()
        };
        ensure!(auth_url.starts_with(if provider == "onedrive" {
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?"
        } else {
            "https://accounts.google.com/o/oauth2/"
        }));
        auth.check(generation)?;
        ensure!(now_ms() < expires_at_ms, invalid_state());
        #[cfg(desktop)]
        callback::listen(
            app.clone(),
            listener,
            attempt_nonce.clone(),
            generation,
            deadline,
            provider.into(),
        )
        .map_err(|_| callback::unavailable())?;
        native::open_external_url(app, &auth_url)?;
        auth.check(generation)?;
        Ok(serde_json::to_value(ByosGdriveAuthStart {
            started: true,
            nonce: attempt_nonce.clone(),
            expires_at_ms,
        })?)
    })();
    if started.is_err() {
        auth.invalidate(Some(&attempt_nonce))?;
        if !delete_pending(&c.personal, &nonce, created)? {
            return Err(invalid_state().into());
        }
    }
    started
}

fn pending_expiry(state: &V, at: i64) -> Option<i64> {
    let created = state["createdAtMs"].as_i64()?;
    let expiry = created.checked_add(AUTH_TIMEOUT.as_millis() as i64)?;
    (created..expiry).contains(&at).then_some(expiry)
}

fn retire_pending(p: &ps_db::Partition, auth: &DriveAuth, nonce: &str, created: i64) -> Result<()> {
    let mut attempt = auth.attempt()?;
    if delete_pending(p, nonce, created)?
        && ((attempt.is_none() && auth.generation.load(Ordering::Acquire) == 0)
            || attempt.as_ref().is_some_and(|a| {
                wire_nonce(&a.nonce) == nonce
                    && created.checked_add(AUTH_TIMEOUT.as_millis() as i64) == Some(a.expires_at_ms)
            }))
    {
        *attempt = None;
        auth.generation.fetch_add(1, Ordering::AcqRel);
    }
    Ok(())
}

fn cancel_auth(p: &ps_db::Partition, auth: &DriveAuth, nonce: &str) -> Result<V> {
    // The pre-lock gate may have observed a cold process with no attempt.
    // Serialize the row check with exchange, including its in-flight window.
    ensure!(!nonce.is_empty(), invalid_state());
    let mut attempt = auth.attempt()?;
    let state = get(p, PKCE_KEY, V::Null)?;
    if !state.is_null() {
        if pending_nonce(&state)? != nonce {
            return Ok(V::Null);
        }
        let created = state["createdAtMs"].as_i64().ok_or_else(invalid_state)?;
        if !delete_pending(p, wire_nonce(nonce), created)? {
            return Ok(V::Null);
        }
    }
    if attempt.as_ref().is_some_and(|a| a.nonce == nonce)
        || (!state.is_null() && attempt.is_none() && auth.generation.load(Ordering::Acquire) == 0)
    {
        *attempt = None;
        auth.generation.fetch_add(1, Ordering::AcqRel);
    }
    Ok(V::Null)
}

fn claim_verifier(
    p: &ps_db::Partition,
    auth: &DriveAuth,
    state: &V,
    provider: &str,
    nonce: &str,
    code: &str,
    at: i64,
) -> Result<(String, u64, V)> {
    ensure!(
        nonempty(state, "provider").unwrap_or("gdrive") == provider
            && pending_nonce(state)? == nonce
            && valid_result(code),
        invalid_state()
    );
    let created = state["createdAtMs"].as_i64().ok_or_else(invalid_state)?;
    let Some(expires_at_ms) = pending_expiry(state, at) else {
        retire_pending(p, auth, wire_nonce(nonce), created)?;
        return Err(invalid_state().into());
    };
    let verifier = nonempty(state, "verifier").ok_or_else(invalid_state)?;
    let options = saved_options(p, state)?;
    // Consume exactly the snapshot used for mode, provider and token routing.
    let generation = auth.exchange(nonce, expires_at_ms, || {
        Ok(p.db.execute(
            "DELETE FROM client_settings WHERE key=?1 AND value=?2",
            params![PKCE_KEY, state.to_string()],
        )? == 1)
    })?;
    Ok((verifier.to_owned(), generation, options))
}

fn saved_options(p: &ps_db::Partition, state: &V) -> Result<V> {
    Ok(if state["options"].is_object() {
        sync_options(&state["options"])
    } else {
        sync_options(&get(p, "byos", V::Null)?)
    })
}

fn pending_metadata(
    p: &ps_db::Partition,
    auth: &DriveAuth,
    at: i64,
    on_resume: impl FnOnce(&V, &str, i64) -> Result<()>,
) -> Result<V> {
    let state = get(p, PKCE_KEY, V::Null)?;
    let (Some(nonce), Some(created)) = (nonempty(&state, "nonce"), state["createdAtMs"].as_i64())
    else {
        return Ok(V::Null);
    };
    let Some(expiry) =
        pending_expiry(&state, at).filter(|_| nonempty(&state, "verifier").is_some())
    else {
        retire_pending(p, auth, nonce, created)?;
        return Ok(V::Null);
    };
    let Ok(attempt_nonce) = pending_nonce(&state) else {
        retire_pending(p, auth, nonce, created)?;
        return Ok(V::Null);
    };
    match auth.resume(&attempt_nonce, expiry) {
        Ok(true) => {
            let resumed = on_resume(&state, &attempt_nonce, expiry);
            // A cancellation or exchange during listener setup retires generation
            // zero. Discard both stale metadata and any stale setup error.
            if auth.check(0).is_err() {
                return Ok(V::Null);
            }
            if let Err(error) = resumed {
                retire_pending(p, auth, nonce, created)?;
                return Err(error);
            }
        }
        Ok(false) => {}
        Err(_) => return Ok(V::Null),
    }
    let mut metadata = saved_options(p, &state)?;
    metadata["nonce"] = json!(attempt_nonce);
    if let Some(provider) = state.get("provider") {
        metadata["provider"] = provider.clone();
    }
    metadata["expiresAtMs"] = json!(expiry);
    Ok(metadata)
}

fn recover_auth(p: &ps_db::Partition, _app: &AppHandle, auth: &DriveAuth) -> Result<V> {
    pending_metadata(p, auth, now_ms(), |_state, _nonce, _expiry| {
        // Restore only the original IPv4 loopback listener, for the remaining
        // lifetime. A queued deep link needs no listener.
        #[cfg(desktop)]
        {
            let provider = nonempty(_state, "provider").unwrap_or("gdrive");
            ensure!(matches!(provider, "gdrive" | "onedrive"));
            let target = nonempty(_state, "returnTo").ok_or_else(invalid_state)?;
            let port = reqwest::Url::parse(target)
                .ok()
                .and_then(|url| url.port())
                .filter(|&port| {
                    port >= 1024 && target == format!("http://127.0.0.1:{port}/oauth/{provider}")
                })
                .ok_or_else(invalid_state)?;
            let ms = u64::try_from(_expiry - now_ms()).map_err(|_| invalid_state())?;
            ensure!(ms > 0, invalid_state());
            let deadline = std::time::Instant::now() + Duration::from_millis(ms).min(AUTH_TIMEOUT);
            let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
                .map_err(|_| callback::unavailable())?;
            callback::listen(
                _app.clone(),
                listener,
                _nonce.to_owned(),
                0,
                deadline,
                provider.into(),
            )
            .map_err(|_| callback::unavailable())?;
        }
        Ok(())
    })
}

fn take_pending_callback(p: &ps_db::Partition, app: &AppHandle) -> Result<V> {
    let runtime = app.state::<crate::State>();
    let auth = &runtime.drive_auth;
    let mut metadata = recover_auth(p, app, auth)?;
    let Some(nonce) = nonempty(&metadata, "nonce").filter(|n| auth.accepts_callback(n)) else {
        return Ok(json!({"url": null}));
    };
    let url = match auth.take_callback(nonce)? {
        Some(url) => Some(url),
        None => native::take_pending_oauth(app, Some(nonce))?,
    };
    metadata["url"] = json!(url);
    Ok(metadata)
}

fn token_exchange_timeout() -> Duration {
    Duration::from_secs(
        if ps_sync_byos::default_network_config().weak_network_mode {
            50
        } else {
            35
        },
    )
}

fn drive_token(api: &ApiClient, provider: &str, grant: V) -> Result<V> {
    let req = api
        .request("POST", &format!("/api/mobile/byos/{provider}/token"))?
        .timeout(token_exchange_timeout())
        .json(&grant);
    // Safe pre-send fallback only (never replays an already-sent authorization_code).
    let (reply, _) = api.send_with_auto_fallback(req, false)?;
    crate::remote::response(reply)
}

fn onedrive_direct_token(client_id: &str, grant: V, return_to: Option<&str>) -> Result<V> {
    let client = ps_sync_byos::apply_network_config(
        reqwest::blocking::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none()),
        &ps_sync_byos::default_network_config(),
    )?
    .build()
    .map_err(reqwest::Error::without_url)?;
    let mut form = vec![("client_id", client_id.to_owned())];
    let grant_type = text(&grant, "grantType")?;
    form.push(("grant_type", grant_type.to_owned()));
    if grant_type == "authorization_code" {
        form.push(("code", text(&grant, "code")?.to_owned()));
        form.push(("code_verifier", text(&grant, "codeVerifier")?.to_owned()));
        form.push((
            "redirect_uri",
            return_to.context("missing redirect_uri")?.to_owned(),
        ));
    } else {
        form.push(("refresh_token", text(&grant, "refreshToken")?.to_owned()));
        form.push((
            "scope",
            "Files.ReadWrite.AppFolder offline_access User.Read".into(),
        ));
    }
    let resp = client
        .post("https://login.microsoftonline.com/common/oauth2/v2.0/token")
        .timeout(token_exchange_timeout())
        .form(&form)
        .send()
        .map_err(reqwest::Error::without_url)?;
    let status = resp.status();
    let bytes = resp.bytes().map_err(reqwest::Error::without_url)?;
    let body: V = serde_json::from_slice(&bytes).unwrap_or(V::Null);
    if !status.is_success() {
        let err = body["error"].as_str().unwrap_or("");
        if err == "invalid_grant" {
            return Err(crate::remote::ApiError("invalid_grant".into()).into());
        }
        if err == "invalid_client" || err == "unauthorized_client" {
            return Err(crate::remote::ApiError("onedrive_client_mismatch".into()).into());
        }
        return Err(crate::remote::ApiError("onedrive_unavailable".into()).into());
    }
    Ok(json!({
        "accessToken": text(&body, "access_token")?,
        "refreshToken": body["refresh_token"].as_str(),
        "expiresIn": body["expires_in"].as_i64().context("invalid expires_in")?,
    }))
}

fn nonempty<'a>(data: &'a V, key: &str) -> Option<&'a str> {
    data[key].as_str().filter(|s| !s.trim().is_empty())
}

fn update_token(config: &mut V, token: &V, at: i64) -> Result<()> {
    let lifetime = token["expiresIn"]
        .as_i64()
        .filter(|n| *n > 0)
        .and_then(|n| n.checked_mul(1000))
        .context("invalid token lifetime")?;
    config["expiresAtMs"] = json!(at.checked_add(lifetime).context("invalid token expiry")?);
    config["accessToken"] = json!(nonempty(token, "accessToken").context("missing access token")?);
    if let Some(refresh) = nonempty(token, "refreshToken") {
        config["refreshToken"] = json!(refresh);
    }
    ensure!(
        nonempty(config, "refreshToken").is_some(),
        "missing refresh token"
    );
    Ok(())
}

fn apply_auth_choices(options: &mut V, args: &V) {
    if let Some(enabled) = args["autoSyncOnLaunch"].as_bool() {
        if !enabled {
            options["autoSyncMode"] = json!("off");
        } else if options["autoSyncMode"] == "off" {
            options["autoSyncMode"] = json!(management::DEFAULT_AUTO_SYNC_MODE);
        }
        options["autoSyncOnLaunch"] = json!(enabled);
    }
    if args["syncBookFiles"].is_boolean() {
        options["syncBookFiles"] = args["syncBookFiles"].clone();
    }
}

fn configure_options(status: &V, input: &V) -> Result<V> {
    // Endpoint-only changes must preserve opt-outs on every backend.
    let mut options = sync_options(status);
    apply_auth_choices(&mut options, input);
    if let Some(mode) = input.get("autoSyncMode") {
        let mode = management::validate_auto_sync_mode(mode.as_str().context("autoSyncMode")?)?;
        options["autoSyncMode"] = json!(mode);
        options["autoSyncOnLaunch"] = json!(mode != "off");
    }
    Ok(options)
}

fn finish_auth(c: &mut Client, args: &V, auth: &DriveAuth, provider: &str) -> Result<V> {
    let pending = get(&c.personal, PKCE_KEY, V::Null)?;
    let direct_pkce = provider == "onedrive" && pending["authMode"] == "direct_pkce";
    let custom_cid = nonempty(&pending, "customClientId").map(str::to_owned);
    let pending_return_to = nonempty(&pending, "returnTo").map(str::to_owned);
    let api = c.api()?;
    if !direct_pkce {
        check_relay_origin(&pending, api.base_url())?;
    }
    let code = text(args, "code")?;
    let at = now_ms();
    let (verifier, generation, mut options) = claim_verifier(
        &c.personal,
        auth,
        &pending,
        provider,
        text(args, "nonce")?,
        code,
        at,
    )?;
    apply_auth_choices(&mut options, args);
    let grant = json!({
        "grantType": "authorization_code",
        "code": code,
        "codeVerifier": verifier,
    });
    let token = if direct_pkce {
        let cid = custom_cid.as_deref().ok_or_else(invalid_state)?;
        onedrive_direct_token(cid, grant, pending_return_to.as_deref())?
    } else {
        drive_token(&api, provider, grant)?
    };
    auth.check(generation)?;
    if provider == "onedrive" {
        let mut config = json!({
            "provider": provider,
            "relayOrigin": api.base_url(),
            "endpointUrl": "https://graph.microsoft.com/v1.0",
            "authMode": if direct_pkce { "direct_pkce" } else { "relay" },
        });
        if let Some(cid) = &custom_cid {
            config["customClientId"] = json!(cid);
        }
        update_token(&mut config, &token, at)?;
        let drive = ps_sync_byos::OneDriveRemote::new(text(&config, "accessToken")?.into(), None)?;
        let profile = drive.profile()?;
        drive.root()?;
        config["accountId"] = json!(text(&profile, "id")?);
        config["accountName"] = profile["displayName"].clone();
        let label = nonempty(&profile, "mail")
            .or_else(|| nonempty(&profile, "userPrincipalName"))
            .unwrap_or("OneDrive");
        config["accountEmail"] = json!(label);
        let status = connected(provider, label, &options);
        auth.commit(generation, || {
            commit_config(&c.personal, &mut c.vault, Some(config), &status)
        })?;
        return load_status(&c.personal, &c.vault);
    }
    let mut config = json!({"provider":"gdrive","relayOrigin":api.base_url(),"endpointUrl":"https://www.googleapis.com/drive/v3"});
    update_token(&mut config, &token, at)?;
    let drive = GoogleDriveRemote::new(text(&config, "accessToken")?.to_owned(), None)?;
    let account = drive.test_connection()?;
    let email = nonempty(&token, "accountEmail")
        .or(account.email.as_deref())
        .filter(|s| !s.trim().is_empty());
    config["accountEmail"] = json!(email);
    config["accountName"] =
        json!(nonempty(&token, "accountName").or(account.display_name.as_deref()));
    if email.is_none() {
        // Never reuse another anonymous Drive's journal checkpoints.
        config["accountId"] = json!(id());
    }
    let status = connected("gdrive", email.unwrap_or("Google Drive"), &options);
    auth.commit(generation, || {
        commit_config(&c.personal, &mut c.vault, Some(config), &status)
    })?;
    load_status(&c.personal, &c.vault)
}

fn connected(provider: &str, label: &str, input: &V) -> V {
    let mut status = empty();
    status["connected"] = json!(true);
    status["provider"] = json!(provider);
    status["endpointLabel"] = json!(label);
    let mut policy = SyncPolicy {
        sync_book_files: input["syncBookFiles"].as_bool().unwrap_or(true),
        ..Default::default()
    };
    if let Some(mode) = input["autoSyncMode"].as_str() {
        policy.auto_sync_mode = management::validate_auto_sync_mode(mode)
            .unwrap_or(management::DEFAULT_AUTO_SYNC_MODE)
            .to_owned();
    } else if let Some(enabled) = input["autoSyncOnLaunch"].as_bool() {
        policy.auto_sync_mode = if enabled {
            management::DEFAULT_AUTO_SYNC_MODE.to_owned()
        } else {
            "off".to_owned()
        };
    }
    policy.project(&mut status);
    status
}

fn empty() -> V {
    json!({
        "connected": false,
        "provider": null,
        "endpointLabel": "",
        "syncBookFiles": true,
        "syncPolicy": SyncPolicy::default(),
        "autoSyncOnLaunch": true,
        "lastSyncAt": null,
        "pendingKnown": false,
        "pendingOps": 0,
        "pendingOpsForDestination": 0,
        "pendingMainOps": 0,
        "pendingExtensionOps": 0,
        "pendingDeletions": 0,
        "conflicts": []
    })
}

// Status reads run on a different lane. Never recover an intent between its
// SQLite write and the corresponding vault operation in this process.
static CONFIG_LOCK: Mutex<()> = Mutex::new(());
const COMMIT_KEY: &str = "byos_config_commit";

fn config_intent(revision: &str, status: &V) -> V {
    // Only project public fields. In particular, don't journal the input,
    // the vault value, a credential hash or the conflict descriptions.
    json!({"version":1, "revision":revision, "connected":status["connected"],
        "provider":status["provider"], "endpointLabel":status["endpointLabel"],
        "lastSyncAt":status["lastSyncAt"], "options":sync_options(status)})
}

fn settle_config(p: &ps_db::Partition, intent: &V, applied: bool) -> Result<()> {
    let tx = p.db.unchecked_transaction()?;
    ensure!(
        tx.execute(
            "DELETE FROM client_settings WHERE key=? AND value=?",
            params![COMMIT_KEY, intent.to_string()]
        )? == 1,
        "configuration changed"
    );
    if applied {
        set(p, "byos_history_destination", &intent["target"])?;
        let mut status = if intent["connected"] == true {
            let mut status = connected(
                text(intent, "provider")?,
                text(intent, "endpointLabel")?,
                &intent["options"],
            );
            status["lastSyncAt"] = intent["lastSyncAt"].clone();
            status
        } else {
            empty()
        };
        tx.execute(
            "DELETE FROM client_settings WHERE key=?",
            [ORIGINALS_DESTINATION],
        )?;
        let mut policy = SyncPolicy::load(p)?;
        if status["connected"] == true {
            policy.sync_book_files = status["syncBookFiles"] == true;
            if let Some(mode) = intent["options"]["autoSyncMode"].as_str() {
                policy.auto_sync_mode = management::validate_auto_sync_mode(mode)
                    .unwrap_or(management::DEFAULT_AUTO_SYNC_MODE)
                    .to_owned();
            } else if let Some(enabled) = intent["options"]["autoSyncOnLaunch"].as_bool() {
                if !enabled {
                    policy.auto_sync_mode = "off".into();
                } else if policy.auto_sync_mode == "off" {
                    policy.auto_sync_mode = management::DEFAULT_AUTO_SYNC_MODE.to_owned();
                }
            }
        }
        policy.project(&mut status);
        set(p, POLICY_KEY, &status["syncPolicy"])?;
        set(p, "byos", &status)?;
    }
    tx.commit()?;
    Ok(())
}

fn load_status(p: &ps_db::Partition, vault: &impl KeyStore) -> Result<V> {
    let _guard = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("configuration locked"))?;
    let intent = get(p, COMMIT_KEY, V::Null)?;
    if !intent.is_null() {
        ensure!(
            intent["version"] == 1
                && intent["connected"].is_boolean()
                && nonempty(&intent, "revision").is_some(),
            "invalid configuration commit"
        );
        let applied = match vault.get(CONFIG_KEY).context("vault_error")? {
            Some(raw) => {
                let config: V = serde_json::from_str(&raw)?;
                intent["connected"] == true
                    && config["byosRevision"] == intent["revision"]
                    && config["provider"] == intent["provider"]
            }
            None => intent["connected"] == false,
        };
        settle_config(p, &intent, applied)?;
    }
    let mut status = get(p, "byos", empty())?;
    if status["connected"] == true
        && get(p, "byos_history_destination", V::Null)?.is_null()
        && let Ok(cfg) = stored_config(vault)
        && let Ok(key) = destination_id(&cfg)
    {
        set(p, "byos_history_destination", &json!(key))?;
    }
    SyncPolicy::load(p)?.project(&mut status);
    Ok(status)
}

fn commit_config(
    p: &ps_db::Partition,
    vault: &mut impl KeyStore,
    config: Option<V>,
    status: &V,
) -> Result<()> {
    let _guard = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("configuration locked"))?;
    ensure!(status["connected"] == config.is_some());
    let revision = id();
    let mut intent = config_intent(&revision, status);
    intent["target"] = json!(config.as_ref().and_then(|cfg| destination_id(cfg).ok()));
    set(p, COMMIT_KEY, &intent)?;
    if let Some(mut config) = config {
        config["byosRevision"] = json!(revision);
        vault
            .set(CONFIG_KEY, &config.to_string())
            .context("vault_error")?;
    } else {
        vault.remove(CONFIG_KEY).context("vault_error")?;
    }
    settle_config(p, &intent, true)
}

fn journal_status(p: &ps_db::Partition, mut status: V) -> Result<V> {
    let journal = Journal::open(&p.db)?;
    status["conflicts"] = serde_json::to_value(journal.pending_conflicts()?)?;
    {
        let overview = management::get_sync_overview(p)?;
        if status["lastSyncAt"].is_null() && !overview["lastSyncAt"].is_null() {
            status["lastSyncAt"] = overview["lastSyncAt"].clone();
        }
        let pending = overview["pendingCount"].as_u64().unwrap_or(0);
        status["pendingKnown"] = overview["pendingKnown"].clone();
        status["pendingOps"] = json!(pending);
        status["pendingOpsForDestination"] = json!(pending);
        status["pendingMainOps"] = overview["pendingOperations"].clone();
        status["pendingExtensionOps"] = overview["pendingExtensionOperations"].clone();
        status["pendingDeletions"] = overview["pendingDeletions"].clone();
        status["latestAttempt"] = overview["latestAttempt"].clone();
        status["retryAt"] = overview["retryAt"].clone();
        status["latestFailure"] = overview["latestFailure"].clone();
        status["deletionWarnings"] = overview["deletionWarnings"].clone();
    }
    Ok(status)
}

pub(crate) fn refresh_status(p: &ps_db::Partition, vault: &impl KeyStore) -> Result<V> {
    let status = load_status(p, vault)?;
    journal_status(p, status)
}

fn stored_config(vault: &impl KeyStore) -> Result<V> {
    let raw = vault
        .get(CONFIG_KEY)
        .context("vault_error")?
        .context("cloud disconnected")?;
    Ok(serde_json::from_str(&raw)?)
}

// Only the original relay may receive a verifier or refresh token. Legacy
// credentials without a binding must be reauthorized, never guessed.
fn check_relay_origin(config: &V, origin: &str) -> Result<()> {
    ensure!(
        config["relayOrigin"] == origin,
        crate::remote::ApiError("invalid_grant".into())
    );
    Ok(())
}

fn drive_refresh_client(api_origin: &str) -> Result<ApiClient> {
    // The registered exchange route is public. Never attach a site login to a refresh.
    ApiClient::with_base_url(None, env!("CARGO_PKG_VERSION"), api_origin)
}

fn refresh_drive(app: &AppHandle, destination: &str, api_origin: &str) -> Result<String> {
    static REFRESH: Mutex<()> = Mutex::new(());
    let _refresh = REFRESH
        .lock()
        .map_err(|_| anyhow::anyhow!("refresh locked"))?;
    if let Some(control) = ps_sync_byos::current_active_control() {
        control.check_cancelled()?;
    }
    let mut vault = native::vault(app);
    let mut config = stored_config(&vault)?;
    ensure!(
        matches!(text(&config, "provider")?, "gdrive" | "onedrive")
            && destination_id(&config)? == destination
    );
    let direct_pkce =
        text(&config, "provider")? == "onedrive" && config["authMode"] == "direct_pkce";
    if !direct_pkce {
        check_relay_origin(&config, api_origin)?;
    }
    let refresh_token = nonempty(&config, "refreshToken").context("missing refresh token")?;
    let at = now_ms();
    let grant = json!({
        "grantType": "refresh_token",
        "refreshToken": refresh_token,
    });
    let token = if direct_pkce {
        let cid = nonempty(&config, "customClientId").context("missing custom client id")?;
        onedrive_direct_token(cid, grant, None)?
    } else {
        drive_token(
            &drive_refresh_client(api_origin)?,
            text(&config, "provider")?,
            grant,
        )?
    };
    // Never hold the configuration mutex across relay I/O or overwrite a newer login.
    let _guard = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("configuration locked"))?;
    ensure!(
        stored_config(&vault)? == config,
        "cloud configuration changed"
    );
    update_token(&mut config, &token, at)?;
    vault
        .set(CONFIG_KEY, &config.to_string())
        .context("vault_error")?;
    if let Some(control) = ps_sync_byos::current_active_control() {
        control.check_cancelled()?;
    }
    Ok(text(&config, "accessToken")?.to_owned())
}

fn cloud(c: &Client, app: &AppHandle, config: &V) -> Result<CloudBackend> {
    let provider = DestinationKind::deserialize(&config["provider"])?;
    if matches!(
        provider,
        DestinationKind::GoogleDrive | DestinationKind::OneDrive
    ) {
        let destination = destination_id(config)?;
        let api_origin = crate::remote::get_api_origin(c)?;
        let direct_pkce =
            provider == DestinationKind::OneDrive && config["authMode"] == "direct_pkce";
        if !direct_pkce {
            check_relay_origin(config, &api_origin)?;
        }
        let app = app.clone();
        let refresh = move || refresh_drive(&app, &destination, &api_origin);
        let access = match nonempty(config, "accessToken") {
            Some(access) if config["expiresAtMs"].as_i64().unwrap_or(0) > now_ms() + 60_000 => {
                access.to_owned()
            }
            _ => refresh()?,
        };
        if provider == DestinationKind::OneDrive {
            return Ok(CloudBackend::OneDrive(ps_sync_byos::OneDriveRemote::new(
                access,
                Some(Box::new(refresh)),
            )?));
        }
        // GoogleDriveRemote invokes the callback once on a 401 and retries the same request.
        return Ok(CloudBackend::GoogleDrive(GoogleDriveRemote::new(
            access,
            Some(Box::new(refresh)),
        )?));
    }
    let mut endpoint = text(config, "endpointUrl")?.to_owned();
    let user = config["username"].as_str().unwrap_or("").to_owned();
    let secret = text(config, "secret")?.to_owned();
    let creds = if provider == DestinationKind::S3 {
        if let Some(bucket) = config["bucket"].as_str().filter(|b| !b.is_empty()) {
            ensure!(
                bucket
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-".contains(&c))
                    && !bucket.contains("..")
            );
            endpoint = format!("{}/{bucket}/", endpoint.trim_end_matches('/'));
        }
        Credentials::S3 {
            access: user,
            secret,
            region: config["region"].as_str().unwrap_or("us-east-1").into(),
        }
    } else {
        Credentials::Basic(user, secret)
    };
    Ok(CloudBackend::WebDavOrS3(Remote::new(&endpoint, creds)?))
}

fn drive_probe_result(result: Result<()>, latency: u64) -> Result<V> {
    let ok = result.is_ok();
    let (error_code, message) = match result {
        Ok(()) => (None, format!("连接成功（{latency} ms）")),
        // A 401 can trigger a refresh inside test_connection. Use the same
        // sanitized IPC rejection as an eager refresh in cloud().
        Err(error) if error.is::<crate::remote::ApiError>() => return Err(error),
        Err(error) => {
            if let Some(probe) = error.downcast_ref::<ps_sync_byos::ConnectionTestError>() {
                (
                    Some(probe.error_code),
                    byos_connection_error_message(probe.error_code).to_owned(),
                )
            } else {
                let text = error.to_string();
                let lower = error
                    .chain()
                    .map(|c| c.to_string().to_ascii_lowercase())
                    .collect::<Vec<_>>()
                    .join(" ");
                if text == "cloud HTTP 401 Unauthorized" || text == "cloud HTTP 403 Forbidden" {
                    (
                        Some("auth_failed"),
                        "账号授权已失效或权限不足，请重新连接".to_owned(),
                    )
                } else if lower.contains("407")
                    || lower.contains("proxy")
                    || lower.contains("socks")
                {
                    (
                        Some("proxy_error"),
                        byos_connection_error_message("proxy_error").to_owned(),
                    )
                } else if lower.contains("tls")
                    || lower.contains("ssl")
                    || lower.contains("certificate")
                    || lower.contains("unknownissuer")
                {
                    (
                        Some("tls_error"),
                        byos_connection_error_message("tls_error").to_owned(),
                    )
                } else if lower.contains("timed out") || lower.contains("timeout") {
                    (
                        Some("timeout"),
                        byos_connection_error_message("timeout").to_owned(),
                    )
                } else {
                    (
                        Some("network_error"),
                        management::sanitize_error_summary(&error),
                    )
                }
            }
        }
    };
    Ok(json!({
        "ok": ok,
        "errorCode": error_code,
        "message": message,
        "latencyMs": latency,
    }))
}

fn byos_connection_error_message(error_code: &str) -> &'static str {
    match error_code {
        "auth_failed" => "验证失败，请检查账号、应用密码和访问权限",
        "not_found" => "找不到目录或存储桶，请检查地址",
        "rate_limited" => "云盘请求过于频繁，请稍后重试",
        "service_unavailable" => "云盘服务暂时不可用，请稍后重试",
        "dns_error" => "域名解析失败，请检查地址和网络设置",
        "connection_reset" => "连接被重置，请检查代理或开启弱网稳健模式",
        "http2_error" => "HTTP/2 协议错误，请检查代理或切换网络",
        "proxy_error" => "代理连接失败，请检查梯子是否已开启或点击「自动检测本机代理」",
        "timeout" => "连接超时，请检查代理或开启「弱网稳健模式」后重试",
        "tls_error" => "无法验证服务器证书，请检查代理设置和系统时间",
        _ => "无法连接存储服务，请检查地址和网络",
    }
}

fn destination_id(config: &V) -> Result<String> {
    if config["provider"] == "onedrive" {
        return Ok(format!(
            "{:x}",
            Sha256::digest(format!("onedrive|{}", text(config, "accountId")?))
        ));
    }
    if DestinationKind::deserialize(&config["provider"])? == DestinationKind::GoogleDrive {
        let account = nonempty(config, "accountEmail")
            .or_else(|| nonempty(config, "accountId"))
            .context("Drive account identity")?;
        let material = format!("gdrive|{}", account.trim().to_ascii_lowercase());
        return Ok(format!("{:x}", Sha256::digest(material.as_bytes())));
    }
    let mut endpoint = reqwest::Url::parse(text(config, "endpointUrl")?)?;
    let _ = endpoint.set_username("");
    let _ = endpoint.set_password(None);
    let material = format!(
        "{}|{}|{}|{}|{}",
        text(config, "provider")?,
        endpoint,
        config["bucket"].as_str().unwrap_or(""),
        config["region"].as_str().unwrap_or(""),
        config["username"].as_str().unwrap_or("")
    );
    Ok(format!("{:x}", Sha256::digest(material.as_bytes())))
}
fn drive_checkpoint_key(account_key: &str, folder_id: &str) -> String {
    let material = format!("gdrive-v2|{account_key}|{folder_id}");
    format!("{:x}", Sha256::digest(material.as_bytes()))
}

fn state_key(destination: &str, name: &str) -> String {
    format!("byos_{name}_{destination}")
}
fn stream_id(device: &str, destination: &str) -> String {
    format!(
        "s{:x}",
        Sha256::digest(format!("{device}:{destination}").as_bytes())
    )
}

// Absence must be established by the transport, never by matching error text.
fn object_if_present(result: Result<Vec<u8>>) -> Result<Option<Vec<u8>>> {
    match result {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.is::<CloudObjectMissing>() => Ok(None),
        Err(error) => Err(error),
    }
}

fn original_available(marker: Result<Vec<u8>>, identity: &str) -> Result<bool> {
    if let Some(bytes) = object_if_present(marker)? {
        ensure!(bytes == identity.as_bytes(), "original identity mismatch");
        return Ok(true);
    }
    Ok(false)
}

#[derive(Default)]
struct Omissions {
    books: Vec<V>,
}

impl Omissions {
    fn add(&mut self, book: &Original, reason: &str) {
        self.books
            .push(json!({"bookId":book.id,"title":book.title,"reason":reason}));
    }
    fn report(&self, result: &mut V) {
        let mut counts = std::collections::BTreeMap::new();
        for book in &self.books {
            *counts
                .entry(book["reason"].as_str().unwrap_or("unreadable"))
                .or_insert(0usize) += 1;
        }
        result["omittedBookFiles"] = json!(self.books.len());
        result["omissionReasons"] = json!(counts);
        result["omittedBooks"] = json!(self.books);
    }
}

struct Original {
    id: String,
    title: String,
    author: String,
    storage_mode: String,
    size: i64,
    identity: String,
    format: String,
    source: Source,
}

enum Source {
    Copy {
        asset: Option<String>,
        binding: Option<String>,
    },
    Link(String),
    Unbound,
    Released,
    Missing,
}

// Keep this query local and cheap. Only the upload/backup path touches files.
fn originals(p: &ps_db::Partition) -> Result<Vec<Original>> {
    ensure!(p.scope == "device");
    let mut stmt=p.db.prepare(
        "SELECT b.id,coalesce(m.title,b.title),coalesce(m.author,b.author,''),b.stable_identity,b.format,
            b.storage_mode,b.availability,b.file_size_bytes,
            (SELECT a.relative_path FROM assets a WHERE a.book_id=b.id
             AND a.kind='source_book' AND a.state='ready' AND a.digest=b.stable_identity LIMIT 1),
            f.uri,b.local_file_released
         FROM local_books b LEFT JOIN file_bindings f ON f.book_id=b.id
         LEFT JOIN book_metadata_overrides m ON m.book_id=b.id
         WHERE b.source_kind IN ('local','personal_cloud') AND b.status!='taken_down'
           AND b.availability!='quarantine'
           AND b.format IN ('EPUB','FIXED_EPUB','TXT','CBZ','ZIP','AZW3','MOBI','MD')
           AND NOT EXISTS(SELECT 1 FROM removed_from_shelf WHERE book_id=b.id)
         ORDER BY b.imported_at DESC,b.id")?;
    let rows = stmt.query_map([], |r| {
        let storage_mode: String = r.get(5)?;
        let availability: String = r.get(6)?;
        let binding: Option<String> = r.get(9)?;
        let source = if r.get::<_, bool>(10)? {
            Source::Released
        } else if availability == "missing" {
            Source::Missing
        } else if storage_mode == "link" {
            binding
                .filter(|s| !s.is_empty())
                .map_or(Source::Unbound, Source::Link)
        } else {
            Source::Copy {
                asset: r.get(8)?,
                binding,
            }
        };
        Ok(Original {
            id: r.get(0)?,
            title: r.get(1)?,
            author: r.get(2)?,
            identity: r.get(3)?,
            format: r.get(4)?,
            storage_mode,
            size: r.get(7)?,
            source,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn file_error(e: &anyhow::Error) -> &'static str {
    match e.downcast_ref::<std::io::Error>().map(std::io::Error::kind) {
        Some(std::io::ErrorKind::NotFound) => "missing",
        Some(std::io::ErrorKind::PermissionDenied) => "permission_lost",
        _ => "unreadable",
    }
}

fn verified_copy(
    p: &ps_db::Partition,
    book: &Original,
    paths: [Option<&str>; 2],
    hash: &str,
    size: usize,
) -> std::result::Result<Verified, &'static str> {
    let dir = p.dir.join("originals");
    let mut reason = "missing";
    let mut checked = std::collections::HashSet::new();
    let mut check = |rel: &str| -> Option<Verified> {
        let path = std::path::Path::new(rel);
        if path.parent() != Some(std::path::Path::new("originals"))
            || !checked.insert(path.to_owned())
        {
            return None;
        }
        let verify = || -> Result<_> {
            let path = reader::confined(&p.dir, rel)?;
            ensure!(path.starts_with(&dir));
            let file = std::fs::File::open(&path)?;
            let mut digest = Sha256::new();
            let len = std::io::copy(&mut file.take(size as u64 + 1), &mut digest)?;
            Ok((
                path,
                len == size as u64 && format!("{:x}", digest.finalize()) == hash,
            ))
        };
        match verify() {
            Ok((path, true)) => return Some(Verified::Private(path)),
            Ok((_, false)) => reason = "changed",
            Err(e) if reason == "missing" => reason = file_error(&e),
            Err(_) => {}
        }
        None
    };
    for rel in paths.into_iter().flatten() {
        if let Some(file) = check(rel) {
            return Ok(file);
        }
    }
    let prefix = format!("{}.", book.id);
    match std::fs::read_dir(&dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                if let Some(name) = entry.file_name().to_str()
                    && name.starts_with(&prefix)
                    && let Some(file) = check(&format!("originals/{name}"))
                {
                    return Ok(file);
                }
            }
        }
        Err(e) if reason == "missing" => return Err(file_error(&e.into())),
        Err(_) => {}
    }
    Err(reason)
}

fn open_link(_app: &AppHandle, uri: &str) -> Result<std::fs::File> {
    #[cfg(target_os = "android")]
    if uri.starts_with("content://") {
        return native::descriptor(_app, uri, "r");
    }
    let path = std::path::Path::new(uri);
    ensure!(
        path.is_absolute() && path.metadata()?.is_file(),
        "unavailable link"
    );
    Ok(std::fs::File::open(path)?)
}

enum Verified {
    Private(std::path::PathBuf),
    Staged(tempfile::TempPath),
}
impl Verified {
    fn path(&self) -> &std::path::Path {
        match self {
            Self::Private(path) => path,
            Self::Staged(path) => path,
        }
    }
}

fn book_identity(identity: &str) -> Option<(&str, usize)> {
    let (hash, len) = identity.strip_prefix("sha256:")?.split_once(':')?;
    let size = len.parse().ok()?;
    (hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && (1..=ps_importer::MAX as usize).contains(&size))
    .then_some((hash, size))
}

// Provider descriptors can be non-seekable and can change between opens.
// Freeze just the verified bytes, never the grant or a user filesystem path.
fn verified_original(
    p: &ps_db::Partition,
    book: &Original,
    omissions: &mut Omissions,
    open: impl FnOnce(&str) -> Result<std::fs::File>,
) -> Result<Option<Verified>> {
    let Some((hash, size)) = book_identity(&book.identity) else {
        omissions.add(book, "invalid_identity");
        return Ok(None);
    };
    let uri = match &book.source {
        Source::Missing | Source::Released => return Ok(None),
        Source::Unbound => {
            omissions.add(book, "missing");
            return Ok(None);
        }
        Source::Copy { asset, binding } => {
            return match verified_copy(p, book, [asset.as_deref(), binding.as_deref()], hash, size)
            {
                Ok(file) => Ok(Some(file)),
                Err(reason) => {
                    omissions.add(book, reason);
                    Ok(None)
                }
            };
        }
        Source::Link(uri) => uri,
    };
    let mut input = match open(uri) {
        Ok(file) => file.take(size as u64 + 1),
        Err(e) => {
            omissions.add(book, file_error(&e));
            return Ok(None);
        }
    };
    let mut stage = tempfile::NamedTempFile::new_in(&p.dir)?;
    let mut digest = Sha256::new();
    let mut buf = vec![0; MAX_SEGMENT];
    let mut read = 0;
    loop {
        let n = match input.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => {
                omissions.add(book, "unreadable");
                return Ok(None);
            }
        };
        digest.update(&buf[..n]);
        stage.write_all(&buf[..n])?;
        read += n;
    }
    if read != size || format!("{:x}", digest.finalize()) != hash {
        omissions.add(book, "changed");
        return Ok(None);
    }
    stage.flush()?;
    Ok(Some(Verified::Staged(stage.into_temp_path())))
}

mod deletions;
use deletions::Deletion;

fn publish_original_controlled(
    remote: &(impl Cloud + Sync),
    book: &Original,
    source_path: &std::path::Path,
    tokens: &[String],
    concurrency: usize,
    control: &SyncControl,
) -> Result<bool> {
    use ps_sync_byos::originals::{begin_restore, discard_stale, restore_original, upload_allowed};
    control.check_cancelled()?;
    let identity = &book.identity;
    let (hash, size) = book_identity(identity).context("invalid original identity")?;
    let prefix = format!("vault/books/{hash}/");
    remote.collection(&prefix)?;
    if !tokens.is_empty() {
        begin_restore(remote, hash, tokens)?;
        if !upload_allowed(remote, hash, tokens)? {
            return Ok(false);
        }
    }
    let info = management::BookTransferInfo {
        book_id: &book.id,
        title: &book.title,
        hash,
        size,
        concurrency,
    };
    ps_sync_byos::originals::with_upload_reservation(remote, hash, |expires| {
        management::upload_original_resumable(remote, source_path, &info, control)?;
        control.check_cancelled()?;
        if upload_allowed(remote, hash, tokens)? {
            // A suspended job must re-list its chunks under a fresh reservation.
            ensure!(
                time::OffsetDateTime::now_utc().unix_timestamp() + 60 < expires,
                "upload reservation expired; retry upload"
            );
            remote.put_new(&format!("{prefix}complete"), identity.as_bytes())?;
            if upload_allowed(remote, hash, tokens)? {
                if tokens.is_empty() {
                    return Ok(true);
                }
                restore_original(remote, hash, tokens)?;
                if upload_allowed(remote, hash, &[])? {
                    return Ok(true);
                }
            }
        }
        discard_stale(
            remote,
            hash,
            size,
            tokens,
            &Uuid::new_v4().simple().to_string(),
        )?;
        Ok(false)
    })
}

#[derive(Default)]
struct SyncOriginalsReport {
    omissions: Omissions,
    uploaded_books: usize,
    downloaded_books: usize,
    bytes_transferred: u64,
}

#[cfg(test)]
fn sync_originals(
    p: &mut ps_db::Partition,
    open: impl Fn(&str) -> Result<std::fs::File>,
    remote: &(impl Cloud + Sync),
    device: &str,
    destination: &str,
) -> Result<Omissions> {
    Ok(sync_originals_controlled(
        p,
        open,
        remote,
        device,
        destination,
        OriginalSelection::All(&V::Null),
        &SyncControl::default(),
    )?
    .omissions)
}

enum OriginalSelection<'a> {
    One(&'a str),
    All(&'a V),
}

impl OriginalSelection<'_> {
    // Network changes arrive on a separate lane while a batch is running.
    // Deferring a transfer must leave it pending, without a missing-file error.
    fn permits_transfer(&self, p: &ps_db::Partition) -> Result<bool> {
        match self {
            Self::One(_) => Ok(true),
            Self::All(args) => management::allow_originals(p, args),
        }
    }
}

// The network may change after opening a large book. Recheck before each
// object request without moving the SQLite connection onto chunk workers.
#[derive(Debug)]
struct TransferDeferred;
impl std::fmt::Display for TransferDeferred {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("original transfer deferred")
    }
}
impl std::error::Error for TransferDeferred {}

struct TransferCloud<'a, C, F>(&'a C, F);
impl<C: Cloud, F: Fn() -> bool> Cloud for TransferCloud<'_, C, F> {
    fn needs_prune_guard(&self) -> bool {
        self.0.needs_prune_guard()
    }
    fn has_new_barrier(&self, hash: &str) -> Result<bool> {
        self.0.has_new_barrier(hash)
    }
    fn list(&self, key: &str) -> Result<Vec<String>> {
        self.0.list(key)
    }
    fn collection(&self, key: &str) -> Result<()> {
        self.0.collection(key)
    }
    fn delete(&self, key: &str) -> Result<()> {
        self.0.delete(key)
    }
    fn get(&self, key: &str) -> Result<Vec<u8>> {
        ensure!((self.1)(), TransferDeferred);
        self.0.get(key)
    }
    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!((self.1)(), TransferDeferred);
        self.0.put_new(key, body)
    }
}

fn sync_originals_controlled(
    p: &mut ps_db::Partition,
    open: impl Fn(&str) -> Result<std::fs::File>,
    remote: &(impl Cloud + Sync),
    device: &str,
    destination: &str,
    selection: OriginalSelection<'_>,
    control: &SyncControl,
) -> Result<SyncOriginalsReport> {
    let only_book_id = match selection {
        OriginalSelection::One(id) => Some(id),
        OriginalSelection::All(_) => None,
    };
    let policy = SyncPolicy::load(p)?;
    let concurrency = usize::from(management::clamp_concurrency(u64::from(
        policy.sync_concurrency,
    )));
    let mut deletions = deletions::reconcile(p, remote, destination)?;
    remote.collection("vault/books/")?;
    let mut omissions = Omissions::default();
    let mut uploaded_books = 0;
    let mut downloaded_books = 0;
    let mut bytes_transferred = 0_u64;
    let books = originals(p)?;
    let automatic = match selection {
        OriginalSelection::All(args) if management::automatic_sync(args) => Some((
            args["networkType"].as_str(),
            management::get_network_prefs(p)?["mobileDataOriginals"] == true,
        )),
        _ => None,
    };
    let transfer = TransferCloud(remote, || {
        automatic.is_none_or(|(hint, consent)| {
            management::automatic_originals(
                &ps_sync_byos::current_system_network_snapshot(),
                hint,
                consent,
            )
        })
    });
    let mut listed = None;
    // A Depth:1 listing can contain an empty folder. Rotate a bounded
    // sample of marker probes across full syncs, even across restarts.
    const PROBE_LIMIT: u64 = 8;
    let cursor_key = state_key(destination, "bookProbeCursor");
    let start = get(p, &cursor_key, V::Null)?.as_u64().unwrap_or(0);
    let mut directories = 0;
    if let Some(target) = only_book_id {
        ensure!(books.iter().any(|book| book.id == target), "unknown book");
    }
    for book in books {
        control.check_cancelled()?;
        if only_book_id.is_some_and(|target| book.id != target) {
            continue;
        }
        let deletion = book_identity(&book.identity).and_then(|(hash, _)| deletions.get(hash));
        if deletion.is_some_and(Deletion::pending) {
            omissions.add(&book, "cleanup_failed");
            continue;
        }
        if !policy.sync_book_files
            || matches!(deletion, Some(Deletion::Deleted(_)))
            || policy.excluded_book_ids.contains(&book.id)
            || (only_book_id.is_none() && matches!(book.source, Source::Released))
        {
            ensure!(only_book_id.is_none(), "original excluded or deleted");
            continue;
        }
        let identity = &book.identity;
        let Some((hash, size)) = book_identity(identity) else {
            omissions.add(&book, "invalid_identity");
            continue;
        };
        let prefix = format!("vault/books/{hash}/");
        let completed = format!("uploaded:{destination}:{device}:{hash}");
        if !matches!(book.source, Source::Missing | Source::Released) {
            if only_book_id.is_none() && get(p, &completed, V::Null)? == true {
                if !selection.permits_transfer(p)? {
                    break;
                }
                // One listing per pass. Flat stores return objects, Depth:1
                // returns directories. Probe an omission before invalidating.
                if listed.is_none() {
                    listed = Some(
                        remote
                            .list("vault/books/")?
                            .into_iter()
                            .collect::<std::collections::HashSet<_>>(),
                    );
                }
                let marker = format!("{prefix}complete");
                let keys = listed.as_ref().context("book listing")?;
                if keys.contains(&marker) {
                    continue;
                }
                if keys.contains(&prefix) {
                    let index = directories;
                    directories += 1;
                    if !(start..start.saturating_add(PROBE_LIMIT)).contains(&index) {
                        continue;
                    }
                }
                if original_available(remote.get(&marker), identity)? {
                    continue;
                }
                p.db.execute("DELETE FROM client_settings WHERE key=?", [&completed])?;
            }
            let Some(source) = verified_original(p, &book, &mut omissions, &open)? else {
                continue;
            };
            if let (Source::Copy { asset: None, .. }, Verified::Private(path)) =
                (&book.source, &source)
            {
                let rel = path
                    .strip_prefix(&p.dir)?
                    .to_str()
                    .context("original path")?
                    .replace('\\', "/");
                p.db.execute("INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state)
                    SELECT id,id,'source_book',?1,?2,stable_identity,'application/octet-stream','ready'
                    FROM local_books WHERE id=?3 AND stable_identity=?4 AND storage_mode='copy'
                    AND local_file_released=0 AND status!='taken_down' ON CONFLICT(id) DO NOTHING",
                    params![rel,size,book.id,identity])?;
            }
            let tokens = match deletion {
                Some(Deletion::Restoring(tokens)) => tokens.as_slice(),
                _ => &[],
            };
            if !selection.permits_transfer(p)? {
                break;
            }
            let published = publish_original_controlled(
                &transfer,
                &book,
                source.path(),
                tokens,
                concurrency,
                control,
            );
            if published
                .as_ref()
                .is_err_and(|e| e.is::<TransferDeferred>())
            {
                break;
            }
            if !published? {
                deletions = deletions::reconcile(p, remote, destination)?;
                if deletions.get(hash).is_some_and(Deletion::pending) {
                    omissions.add(&book, "cleanup_failed");
                }
                continue;
            }
            if matches!(deletion, Some(Deletion::Restoring(_))) {
                deletions::forget(p, destination, hash)?;
            }
            set(p, &completed, &json!(true))?;
            uploaded_books += 1;
            bytes_transferred = bytes_transferred.saturating_add(size as u64);
        } else {
            let format = book.format.as_str();
            let missing = |omissions: &mut Omissions| -> Result<()> {
                p.db.execute("DELETE FROM client_settings WHERE key=?", [&completed])?;
                omissions.add(&book, "remote_missing");
                Ok(())
            };
            if !selection.permits_transfer(p)? {
                break;
            }
            if !original_available(remote.get(&format!("{prefix}complete")), identity)? {
                missing(&mut omissions)?;
                continue;
            }
            let ext = if format == "FIXED_EPUB" {
                "EPUB"
            } else {
                format
            };
            ensure!(ps_db::safe_key(ext));
            let mut dir = p.dir.clone();
            let destination_hash = format!("{:x}", Sha256::digest(destination));
            for component in ["transfers", &destination_hash, hash] {
                dir.push(component);
                if !dir.exists() {
                    std::fs::create_dir(&dir)?;
                }
                ensure!(
                    dir.symlink_metadata()?.is_dir()
                        && dir.canonicalize()?.starts_with(p.dir.canonicalize()?),
                    "invalid transfer directory"
                );
            }
            let dest_tmp = dir.join(format!("original.{ext}"));
            let info = management::BookTransferInfo {
                book_id: &book.id,
                title: &book.title,
                hash,
                size,
                concurrency,
            };
            match management::download_original_resumable(&transfer, &dest_tmp, &info, control) {
                Err(error) if error.is::<TransferDeferred>() => break,
                Ok(()) => {}
                Err(error) if error.is::<CloudObjectMissing>() => {
                    missing(&mut omissions)?;
                    continue;
                }
                Err(error) => return Err(error),
            }
            ps_importer::import_background(p, &dest_tmp, ps_importer::Mode::Copy)?
                .context("original not imported")?;
            let _ = std::fs::remove_file(&dest_tmp);
            let _ = std::fs::remove_file(dir.join("manifest.json"));
            let _ = std::fs::remove_dir(dir);
            set(p, &completed, &json!(true))?;
            downloaded_books += 1;
            bytes_transferred = bytes_transferred.saturating_add(size as u64);
        }
    }
    if only_book_id.is_none() && (directories > 0 || start > 0) {
        let next = start.saturating_add(PROBE_LIMIT);
        set(
            p,
            &cursor_key,
            &json!(if next < directories { next } else { 0 }),
        )?;
    }
    Ok(SyncOriginalsReport {
        omissions,
        uploaded_books,
        downloaded_books,
        bytes_transferred,
    })
}
// Inventory uses the active account/folder's last known generation. No
// credential access, network call, file grant or hashing is needed here.
const ORIGINALS_DESTINATION: &str = "byos_originals_destination";

fn content_inventory(p: &ps_db::Partition, status: &V) -> Result<V> {
    let mut policy = SyncPolicy::load(p)?;
    let mut deletions = std::collections::BTreeMap::new();
    let mut uploaded = std::collections::HashSet::new();
    if status["connected"] == true
        && let Some(destination) = get(p, ORIGINALS_DESTINATION, V::Null)?.as_str()
    {
        deletions = deletions::load(p, destination)?;
        let stream = get(p, &state_key(destination, "streamDevice"), V::Null)?;
        let device = get(p, "device", V::Null)?;
        if let Some(generation) = stream
            .as_str()
            .filter(|s| repair_parent(s).is_some())
            .or(device.as_str())
        {
            let prefix = format!("uploaded:{destination}:{generation}:");
            let mut keys =
                p.db.prepare("SELECT key FROM client_settings WHERE key GLOB ? AND value='true'")?;
            for key in keys.query_map([format!("{prefix}*")], |r| r.get::<_, String>(0))? {
                if let Some(hash) = key?.strip_prefix(&prefix) {
                    uploaded.insert(hash.to_owned());
                }
            }
        }
    }
    let errors: std::collections::HashMap<_, _> = status["omittedBooks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| Some((item["bookId"].as_str()?, item["reason"].as_str()?)))
        .collect();
    let mut books = Vec::new();
    let (mut synced, mut pending, mut excluded, mut failed) = (0, 0, 0, 0);
    for book in originals(p)? {
        let identity = book_identity(&book.identity);
        let deletion = identity.and_then(|(hash, _)| deletions.get(hash));
        let cleanup_failed = deletion.is_some_and(Deletion::pending);
        if cleanup_failed || matches!(deletion, Some(Deletion::Deleted(_))) {
            policy.excluded_book_ids.insert(book.id.clone());
        }
        let stored = cleanup_failed || identity.is_some_and(|(hash, _)| uploaded.contains(hash));
        let include = !policy.excluded_book_ids.contains(&book.id);
        let mut item = json!({"bookId":book.id,"title":book.title,"author":book.author,"format":book.format,
            "fileSizeBytes":identity.map_or(book.size,|(_,len)|len as i64),"storageMode":book.storage_mode,
            "includeOriginal":include,"remoteStored":stored,"cloudAvailable":stored});
        item["cloudDeleted"] = json!(matches!(deletion, Some(Deletion::Deleted(_))));
        item["deletePending"] = json!(cleanup_failed);
        let reason = if identity.is_none() {
            Some("invalid_identity")
        } else {
            errors
                .get(book.id.as_str())
                .copied()
                .filter(|r| *r != "cleanup_failed")
        };
        let state = if cleanup_failed {
            failed += 1;
            item["reason"] = json!("cleanup_failed");
            "error"
        } else if !policy.sync_book_files || !include || matches!(book.source, Source::Released) {
            excluded += 1;
            "excluded"
        } else if let Some(reason) = reason {
            failed += 1;
            item["reason"] = json!(reason);
            "error"
        } else if matches!(book.source, Source::Missing) {
            pending += 1;
            "pending_download"
        } else if stored {
            synced += 1;
            "synced"
        } else {
            pending += 1;
            "pending_upload"
        };
        item["state"] = json!(state);
        books.push(item);
    }
    if !deletions.is_empty() {
        deletions::record_inventory(p, &policy, &deletions)?;
    }
    let count = |query: &str| p.db.query_row(query, [], |r| r.get::<_, i64>(0));
    Ok(
        json!({"policy":policy,"counts":{"books":books.len(),"syncedOriginals":synced,"pendingOriginals":pending,
        "excludedOriginals":excluded,"errorOriginals":failed,
        "marks":count("SELECT count(*) FROM marks WHERE owned=1 AND state='active'")?,
        "bookmarks":count("SELECT count(*) FROM bookmarks")?,
        "groups":count("SELECT count(*) FROM shelves WHERE deleted_at IS NULL")?},"books":books}),
    )
}

struct CommittedSync {
    status: V,
    inventory: V,
    partial: bool,
    conflicts_count: usize,
}

// Keep the persisted status and the attempt terminal state atomic. Never
// return the pre-commit snapshot of the running attempt to the dashboard.
fn commit_sync_report(
    p: &ps_db::Partition,
    attempt: &str,
    account: &str,
    status: V,
    report: &SyncOriginalsReport,
    single: bool,
) -> Result<CommittedSync> {
    let tx = p.db.unchecked_transaction()?;
    let mut status = status;
    // Opening the verified root can revoke a previous key-sync grant.
    SyncPolicy::load(p)?.project(&mut status);
    set(p, "byos", &status)?;
    let mut status = journal_status(p, status)?;
    let conflicts_count = status["conflicts"].as_array().map_or(0, Vec::len);
    let omitted_count = report.omissions.books.len();
    let partial = omitted_count > 0
        || conflicts_count > 0
        || status["deletionWarnings"]
            .as_array()
            .is_some_and(|v| !v.is_empty());
    let inventory = if single {
        content_inventory(p, &status)?
    } else {
        V::Null
    };
    let update = attempts::AttemptUpdate {
        outcome: if partial { "partial" } else { "success" },
        phase: if single { "originals" } else { "completed" },
        upload_count: report.uploaded_books,
        download_count: report.downloaded_books,
        omitted_count,
        ..attempts::AttemptUpdate::success()
    };
    commit_attempt_success(p, attempt, update, (), partial)?;
    status["latestAttempt"] = attempts::receipt(p, account, attempt)?;
    tx.commit()?;
    Ok(CommittedSync {
        status,
        inventory,
        partial,
        conflicts_count,
    })
}

fn valid_attempt_tag(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn commit_attempt_success<T>(
    p: &ps_db::Partition,
    attempt: &str,
    update: attempts::AttemptUpdate<'_>,
    report: T,
    partial: bool,
) -> Result<T> {
    // Establish the non-cancellable commit edge before writing the single
    // terminal attempt/history outcome so a late cancel cannot relabel it.
    management::committing(partial)?;
    attempts::finalize_result(p, attempt, update, Ok(report))
}

#[allow(clippy::too_many_arguments)]
fn finish_failed_attempt(
    p: &ps_db::Partition,
    attempt: &str,
    account: &str,
    checkpoint_key: &str,
    provider: &str,
    phase: &str,
    history_trigger: &str,
    started_at: &str,
    duration_ms: u64,
    error: anyhow::Error,
) -> anyhow::Error {
    let (cancelled, error) = management::seal_terminal_failure(error);
    let failure = management::classify_failure(&error, checkpoint_key, provider, phase);
    let error = match attempts::finalize_result::<()>(
        p,
        attempt,
        attempts::AttemptUpdate::failure(&failure),
        Err(error),
    ) {
        Err(error) => error,
        Ok(()) => unreachable!(),
    };
    let _ = management::append_history_for_account(
        p,
        account,
        management::SyncHistoryEntry {
            id: attempt.to_owned(),
            started_at: started_at.to_owned(),
            finished_at: now(),
            duration_ms,
            trigger: history_trigger.into(),
            outcome: if cancelled { "cancelled" } else { "error" }.into(),
            uploaded_books: 0,
            downloaded_books: 0,
            bytes_transferred: 0,
            conflicts_count: 0,
            omitted_count: 0,
            error_summary: failure["code"].as_str().map(str::to_owned),
        },
    );
    error
}

fn automatic_job_allowed(p: &ps_db::Partition, account: &str, args: &V) -> Result<bool> {
    let mode = SyncPolicy::load(p)?.auto_sync_mode;
    Ok(
        (mode == "smart" || (mode == "launch" && args["trigger"] == "auto_launch"))
            && attempts::retry_at(p, account)? <= now_ms(),
    )
}

fn attempt_account_early(c: &Client) -> String {
    get(&c.personal, "byos_history_destination", V::Null)
        .ok()
        .and_then(|v| {
            v.as_str()
                .filter(|s| !s.is_empty() && s.len() <= 256)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| "unconfigured".to_owned())
}

fn provider_tag(status: &V) -> String {
    match status["provider"].as_str().filter(|p| !p.is_empty()) {
        Some(provider) if valid_attempt_tag(provider) => provider.to_owned(),
        _ => "unknown".to_owned(),
    }
}

fn open_target_existing(
    c: &Client,
    app: &AppHandle,
    attempt: &str,
    provider: &str,
    account_out: &mut String,
) -> Result<(CloudBackend, String, String)> {
    let config = management::finish_open(
        &c.personal,
        attempt,
        provider,
        "credentials",
        stored_config(&c.vault),
    )?;
    let account_key = management::finish_open(
        &c.personal,
        attempt,
        provider,
        "credentials",
        destination_id(&config),
    )?;
    attempts::bind_account(&c.personal, attempt, &account_key)?;
    management::select_history_account(&c.personal, &account_key)?;
    *account_out = account_key.clone();
    let mut remote = management::finish_open(
        &c.personal,
        attempt,
        provider,
        "auth",
        cloud(c, app, &config),
    )?;
    let checkpoint_key = match &mut remote {
        CloudBackend::GoogleDrive(drive) => {
            let folder_id = management::finish_open(
                &c.personal,
                attempt,
                provider,
                "root",
                drive.pin_root_folder(),
            )?;
            drive_checkpoint_key(&account_key, &folder_id)
        }
        CloudBackend::OneDrive(drive) => {
            let root =
                management::finish_open(&c.personal, attempt, provider, "root", drive.root())?;
            drive_checkpoint_key(&account_key, &root)
        }
        CloudBackend::WebDavOrS3(_) => account_key.clone(),
    };
    if let Err(error) =
        management::bind_attempt_root(&c.personal, attempt, &account_key, &checkpoint_key)
    {
        return management::finish_open::<(CloudBackend, String, String)>(
            &c.personal,
            attempt,
            provider,
            "root",
            Err(error),
        );
    }
    Ok((remote, checkpoint_key, account_key))
}

fn open_target_for_attempt(
    c: &Client,
    app: &AppHandle,
    status: &V,
    trigger: &str,
    early: Option<String>,
) -> Result<(CloudBackend, String, String, String, String)> {
    let started_at = now();
    let started = std::time::Instant::now();
    let mut account = attempt_account_early(c);
    let provider = provider_tag(status);
    let attempt = match early {
        Some(attempt) => {
            attempts::bind_provider(&c.personal, &attempt, &provider)?;
            attempt
        }
        None => management::begin_attempt_early(&c.personal, &account, &provider, trigger)?,
    };
    match open_target_existing(c, app, &attempt, &provider, &mut account) {
        Ok((remote, checkpoint_key, resolved_account)) => {
            Ok((remote, checkpoint_key, resolved_account, provider, attempt))
        }
        Err(error) => {
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let error = finish_failed_attempt(
                &c.personal,
                &attempt,
                &account,
                &account,
                &provider,
                "credentials",
                trigger,
                &started_at,
                duration_ms,
                error,
            );
            Err(error)
        }
    }
}

fn delete_target(
    c: &Client,
    app: &AppHandle,
    status: &V,
    ids: &[String],
    early: Option<String>,
) -> Result<V> {
    management::active_control().context("missing job")?;
    let started_at = now();
    let started = std::time::Instant::now();
    let mut account = attempt_account_early(c);
    let provider = provider_tag(status);
    let attempt = match early {
        Some(attempt) => {
            attempts::bind_provider(&c.personal, &attempt, &provider)?;
            attempt
        }
        None => management::begin_attempt_early(&c.personal, &account, &provider, "delete")?,
    };
    let (remote, key, _) = match open_target_existing(c, app, &attempt, &provider, &mut account) {
        Ok(target) => target,
        Err(error) => {
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let error = finish_failed_attempt(
                &c.personal,
                &attempt,
                &account,
                &account,
                &provider,
                "deletion",
                "delete",
                &started_at,
                duration_ms,
                error,
            );
            let state = if error.is::<SyncCancelled>() {
                "skipped"
            } else {
                "failed"
            };
            let mut inventory = content_inventory(&c.personal, status)?;
            inventory["results"] = json!(
                ids.iter()
                    .map(|id| json!({
                        "bookId": id,
                        "state": state,
                        "status": state,
                        "errorSummary": management::sanitize_error_summary(&error)
                    }))
                    .collect::<Vec<_>>()
            );
            return Ok(inventory);
        }
    };
    let inventory = delete_books(&c.personal, &remote, &key, status, ids).map_err(|error| {
        finish_failed_attempt(
            &c.personal,
            &attempt,
            &account,
            &key,
            &provider,
            "deletion",
            "delete",
            &started_at,
            u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            error,
        )
    })?;
    let results = inventory["results"].as_array().cloned().unwrap_or_default();
    let states: Vec<&str> = results
        .iter()
        .filter_map(|row| row["state"].as_str())
        .collect();
    let confirmed = states.iter().filter(|state| **state == "confirmed").count();
    let failed = states.iter().filter(|state| **state == "failed").count();
    let pending = states.iter().filter(|state| **state == "pending").count();
    let skipped = states.iter().filter(|state| **state == "skipped").count();
    let missing = states.iter().filter(|state| **state == "missing").count();
    let unresolved = failed + pending + skipped + missing;
    let outcome = if unresolved == 0 {
        "success"
    } else if confirmed > 0 {
        "partial"
    } else if skipped > 0 && failed == 0 && pending == 0 && missing == 0 {
        "cancelled"
    } else {
        "error"
    };
    let partial = outcome != "success";
    let failure = results
        .iter()
        .filter_map(|row| row.get("failure").filter(|v| v.is_object()))
        .max_by_key(|failure| failure["retryAfterSeconds"].as_u64().unwrap_or(0));
    let code = failure
        .and_then(|f| f["code"].as_str())
        .or((partial && outcome != "cancelled").then_some("unknown"));
    let update = attempts::AttemptUpdate {
        outcome,
        phase: "deletion",
        error_code: code,
        omitted_count: unresolved,
        ..failure
            .map(attempts::AttemptUpdate::failure)
            .unwrap_or_else(attempts::AttemptUpdate::success)
    };
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    // The per-book receipts are final even if a stop raced the last sweep.
    management::seal_deletion();
    attempts::finalize_result(&c.personal, &attempt, update, Ok(()))?;
    let _ = management::append_history_for_account(
        &c.personal,
        &account,
        management::SyncHistoryEntry {
            id: attempt.clone(),
            started_at,
            finished_at: now(),
            duration_ms,
            trigger: "delete".into(),
            outcome: outcome.into(),
            uploaded_books: 0,
            downloaded_books: 0,
            bytes_transferred: 0,
            conflicts_count: 0,
            omitted_count: unresolved,
            error_summary: if outcome == "cancelled" {
                Some("cancelled".into())
            } else {
                code.map(str::to_owned)
            },
        },
    );
    let mut inventory = inventory;
    inventory["deletionOutcome"] = json!(outcome);
    Ok(inventory)
}

#[cfg(test)]
fn delete_cloud_book(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
    status: V,
    book_id: &str,
) -> Result<V> {
    delete_books(p, remote, destination, &status, &[book_id.to_string()])
}

fn delete_books(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
    status: &V,
    ids: &[String],
) -> Result<V> {
    ensure!(status["connected"] == true && p.scope == "device");
    let known = originals(p)?;
    let identities: Vec<_> = ids
        .iter()
        .filter_map(|id| {
            known
                .iter()
                .find(|book| book.id == *id)
                .map(|book| book.identity.as_str())
        })
        .collect();
    let errors = deletions::batch(
        p,
        remote,
        destination,
        &identities,
        SyncPolicy::load(p)?.sync_concurrency.into(),
    )?;
    let records = deletions::load(p, destination)?;
    let mut results = Vec::new();
    let invalid = anyhow::anyhow!("invalid original identity");
    for id in ids {
        let result = (|| -> std::result::Result<&str, &anyhow::Error> {
            let Some(book) = known.iter().find(|b| b.id == *id) else {
                return Ok("missing");
            };
            let (hash, _) = book_identity(&book.identity).ok_or(&invalid)?;
            if let Some(error) = errors.get(hash) {
                return Err(error);
            }
            Ok(match records.get(hash) {
                Some(deletions::Deletion::Deleted(_)) => "confirmed",
                Some(record) if record.pending() => "pending",
                _ if management::active_control().is_some_and(|c| c.is_cancelled()) => "skipped",
                _ => "failed",
            })
        })();
        let message = result.err().map(management::sanitize_error_summary);
        let failure = result.err().map(|e| {
            management::classify_failure(e, destination, &provider_tag(status), "deletion")
        });
        let state = result.unwrap_or("failed");
        let message = message.or_else(|| {
            Some(
                match state {
                    "missing" => "未找到这本书",
                    "pending" => "删除已排队，等待云盘确认",
                    "skipped" => "任务已取消，未处理这本书",
                    "failed" => "云盘未确认删除",
                    _ => return None,
                }
                .to_owned(),
            )
        });
        results.push(json!({"bookId":id,"state":state,"status":state,"errorSummary":message,"failure":failure}));
    }
    let mut inventory = content_inventory(p, status)?;
    inventory["results"] = json!(results);
    Ok(inventory)
}

// One durable reservation per destination. Never derive bytes for a
// reserved sequence from the (possibly edited) library a second time.
fn pending_schema(p: &ps_db::Partition) -> Result<()> {
    p.db.execute_batch(
        "CREATE TABLE IF NOT EXISTS byos_pending(
      destination TEXT PRIMARY KEY,stream TEXT NOT NULL,seq INTEGER NOT NULL,
      path TEXT NOT NULL,bytes BLOB NOT NULL) STRICT",
    )?;
    Ok(())
}

fn journal_head_key(destination: &str, stream: &str) -> String {
    format!("{destination}/{stream}")
}

fn local_journal_heads(
    db: &rusqlite::Connection,
    destination: &str,
    stream: &str,
) -> Result<Vec<(u64, String)>> {
    let load = |key: &str| -> Result<Vec<(u64, String)>> {
        let mut stmt = db.prepare_cached(
            "SELECT seq,digest FROM journal_heads WHERE device=? AND epoch=1 ORDER BY seq",
        )?;
        let rows = stmt.query_map([key], |r| Ok((r.get::<_, u64>(0)?, r.get::<_, String>(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    };
    let scoped = load(&journal_head_key(destination, stream))?;
    if scoped.is_empty() {
        return load(stream);
    }
    if scoped[0].0 > 1 {
        let mut merged = std::collections::BTreeMap::new();
        for (seq, digest) in load(stream)?.into_iter().chain(scoped) {
            if let Some(existing) = merged.insert(seq, digest.clone()) {
                ensure!(existing == digest, "immutable segment mismatch");
            }
        }
        return Ok(merged.into_iter().collect());
    }
    Ok(scoped)
}

fn stage_next(
    p: &ps_db::Partition,
    stream: &str,
    destination: &str,
    cursor: &mut i64,
) -> Result<bool> {
    let tx = p.db.unchecked_transaction()?;
    let journal = Journal::open(&tx)?;
    // A legacy client could commit a head before its settings checkpoint.
    // Reconcile that gap before reserving a sequence on the upgraded client.
    if let Some((head, digest)) = local_journal_heads(&tx, destination, stream)?.pop() {
        let checkpoint = get(p, &state_key(destination, "seq"), json!(0))?
            .as_u64()
            .context("seq")?;
        ensure!(checkpoint <= head, "checkpoint ahead of journal");
        if head != checkpoint {
            set(p, &state_key(destination, "seq"), &json!(head))?;
            set(p, &state_key(destination, "lastDigest"), &json!(digest))?;
        }
    }
    let pending = journal.outgoing_for(destination, *cursor, &SyncPolicy::load(p)?.tables())?;
    if pending.is_empty() {
        tx.commit()?;
        return Ok(false);
    }
    let seq = get(p, &state_key(destination, "seq"), json!(0))?
        .as_u64()
        .context("seq")?
        .checked_add(1)
        .context("sequence overflow")?;
    let last = get(p, &state_key(destination, "lastDigest"), V::Null)?;
    ensure!(
        (seq == 1 && last.is_null()) || (seq > 1 && last.is_string()),
        "missing previous digest"
    );
    let mut n = pending.len();
    while n > 1 && serde_json::to_vec(&pending[..n])?.len() + 100 > MAX_SEGMENT {
        n /= 2;
    }
    let segment = Segment::new(stream, 1, seq, last.as_str(), &pending[..n])?;
    tx.execute(
        "INSERT INTO byos_pending VALUES(?,?,?,?,?)",
        params![destination, stream, seq, segment.path, segment.bytes],
    )?;
    let next = tx.query_row(
        "SELECT rowid FROM journal_ops WHERE id=?",
        [&pending[n - 1].operation_id],
        |r| r.get::<_, i64>(0),
    )?;
    tx.commit()?;
    *cursor = next;
    Ok(true)
}

fn flush_pending(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    stream: &str,
    destination: &str,
    retry: bool,
) -> Result<()> {
    let journal = Journal::open(&p.db)?;
    let Some((reserved, seq, segment)) =
        p.db.query_row(
            "SELECT stream,seq,path,bytes FROM byos_pending WHERE destination=?",
            [destination],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, u64>(1)?,
                    Segment {
                        path: r.get(2)?,
                        bytes: r.get(3)?,
                    },
                ))
            },
        )
        .optional()?
    else {
        return Ok(());
    };
    ensure!(
        stream == reserved
            && segment.path
                == format!(
                    "vault/journals/{stream}/1-{seq}-{}.ndjson",
                    segment.digest()
                )
    );
    // A failed probe leaves the exact reservation intact for the next sync.
    if retry && let Some(bytes) = object_if_present(remote.get(&segment.path))? {
        ensure!(bytes == segment.bytes, "immutable segment mismatch");
    } else {
        // A confirmed absent reservation can be restaged without disabled rows.
        if retry {
            let tables = SyncPolicy::load(p)?.tables();
            for line in segment
                .bytes
                .split(|b| *b == b'\n')
                .filter(|s| !s.is_empty())
            {
                let op: V = serde_json::from_slice(line)?;
                if !ps_sync_byos::sync_row_enabled(&tables, text(&op, "table")?, &op["row"]) {
                    p.db.execute(
                        "DELETE FROM byos_pending WHERE destination=? AND path=?",
                        params![destination, segment.path],
                    )?;
                    return Ok(());
                }
            }
        }
        segment.upload(remote)?;
    }
    let tx = p.db.unchecked_transaction()?;
    let previous = get(p, &state_key(destination, "seq"), json!(0))?;
    ensure!(
        previous.as_u64().and_then(|v| v.checked_add(1)) == Some(seq),
        "checkpoint changed"
    );
    journal.replay_in(&tx, &segment.path, &segment.bytes, Some(destination))?;
    set(p, &state_key(destination, "seq"), &json!(seq))?;
    set(
        p,
        &state_key(destination, "lastDigest"),
        &json!(segment.digest()),
    )?;
    ensure!(
        tx.execute(
            "DELETE FROM byos_pending WHERE destination=? AND seq=? AND path=?",
            params![destination, seq, segment.path]
        )? == 1
    );
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod replication;

fn journal_keys(remote: &impl Cloud) -> Result<Vec<String>> {
    let mut keys = remote.list("vault/journals/")?;
    for dir in keys.clone().iter().filter(|k| k.ends_with('/')) {
        keys.extend(remote.list(dir)?)
    }
    keys.retain(|s| s.ends_with(".ndjson"));
    keys.sort_unstable();
    keys.dedup();
    Ok(keys)
}

// Keep the first repair compatible. Subsequent prefixes identify the exact
// predecessor, without unbounded path growth or conflating sibling repairs.
fn repair_key(stream: &str) -> String {
    if repair_parent(stream).is_some() {
        stream_id(stream, "repair")
    } else {
        stream.to_owned()
    }
}
fn repair_parent(stream: &str) -> Option<&str> {
    let (parent, generation) = stream.rsplit_once("_r")?;
    (parent.len() == 65
        && parent.starts_with('s')
        && generation.len() == 32
        && generation.bytes().all(|b| b.is_ascii_hexdigit()))
    .then_some(parent)
}

// Single-book transfers may be the only writes to this destination. Give
// them the same immutable loss detector without listing or sending metadata.
// A previously installed marker must never be silently recreated here.
fn install_generation_marker(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    stream: &str,
    device: &str,
) -> Result<()> {
    let marker_key = state_key(destination, "generationMarker");
    let previous = get(p, &marker_key, V::Null)?;
    if previous == stream {
        return Ok(());
    }
    remote.collection("vault/")?;
    remote.collection("vault/journals/")?;
    remote.collection(&format!("vault/journals/{stream}/"))?;
    let marker = format!("vault/journals/{stream}/generation");
    match object_if_present(remote.get(&marker))? {
        Some(bytes) => ensure!(bytes == stream.as_bytes(), "invalid generation marker"),
        None => remote.put_new(&marker, stream.as_bytes())?,
    }
    let tx = p.db.unchecked_transaction()?;
    if previous.is_null() && get(p, &state_key(destination, "seq"), json!(0))? == 0 {
        // Older clients could remember original-only uploads with no journal
        // head. Revalidate those receipts once on the next eligible transfer.
        tx.execute(
            "DELETE FROM client_settings WHERE substr(key,1,length(?1))=?1",
            [format!("uploaded:{destination}:{device}:")],
        )?;
    }
    set(p, &marker_key, &json!(stream))?;
    tx.commit()?;
    Ok(())
}

// A Drive folder can be emptied without changing its id. Verify every locally
// acknowledged name before sending anything, including a pending reservation.
// A second exact-name probe protects against an out-of-date listing.
fn drive_generation(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    stream: &str,
) -> Result<(String, Vec<String>)> {
    let keys = journal_keys(remote)?;
    let heads = local_journal_heads(&p.db, destination, stream)?;
    let predecessor_end = heads.last().map_or(0, |h| h.0);
    let mut last = 0;
    // A marker also covers devices that only uploaded original files.
    let mut missing = false;
    if get(p, &state_key(destination, "generationMarker"), V::Null)? == stream {
        let marker = format!("vault/journals/{stream}/generation");
        match object_if_present(remote.get(&marker))? {
            Some(bytes) => ensure!(bytes == stream.as_bytes(), "invalid generation marker"),
            None => missing = true,
        }
    }
    for (seq, digest) in heads {
        ensure!(seq == last + 1, "incomplete local journal");
        last = seq;
        let path = format!("vault/journals/{stream}/1-{seq}-{digest}.ndjson");
        if keys.binary_search(&path).is_err() {
            let Some(bytes) = object_if_present(remote.get(&path))? else {
                missing = true;
                break;
            };
            ensure!(
                format!("{:x}", Sha256::digest(bytes)) == digest,
                "immutable segment mismatch"
            );
        }
    }
    if !missing {
        let checkpoint = get(p, &state_key(destination, "seq"), json!(0))?;
        ensure!(
            checkpoint.as_u64().is_some_and(|seq| seq <= last),
            "checkpoint ahead of journal"
        );
        return Ok((stream.to_owned(), keys));
    }

    // Keep the account/folder namespace and old replay history. A new device
    // id starts a chain at 1 and resends the live lineage, including conflicts.
    let parent = repair_key(stream);
    let next = format!("{parent}_r{}", Uuid::new_v4().simple());
    let tx = p.db.unchecked_transaction()?;
    tx.execute(
        "DELETE FROM byos_pending WHERE destination=?",
        [destination],
    )?;
    tx.execute(
        "DELETE FROM journal_delivered WHERE destination=?",
        [destination],
    )?;
    // Keep exact predecessor ids and their final sequences. This also
    // covers a second loss during repair, when no intermediate head survives.
    let history_key = state_key(destination, "repairHistory");
    let mut history: Vec<(String, u64)> = serde_json::from_value(get(p, &history_key, json!([]))?)?;
    history.insert(0, (stream.to_owned(), predecessor_end));
    history.truncate(128);
    set(p, &history_key, &json!(history))?;
    set(p, &state_key(destination, "streamDevice"), &json!(next))?;
    set(p, &state_key(destination, "seq"), &json!(0))?;
    set(p, &state_key(destination, "lastDigest"), &V::Null)?;
    set(p, &state_key(destination, "restoreDeletions"), &json!(true))?;
    extensions::journal::reset_delivery(&p.db, destination)?;
    tx.commit()?;
    Ok((next, keys))
}

#[cfg(test)]
fn transfer_metadata(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    stream_device: &str,
    destination: &str,
) -> Result<()> {
    transfer_listed(p, remote, stream_device, destination, None)
}

fn transfer_listed(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    stream_device: &str,
    destination: &str,
    listing: Option<Vec<String>>,
) -> Result<()> {
    let journal = Journal::open(&p.db)?;
    pending_schema(p)?;
    flush_pending(p, remote, stream_device, destination, true)?;
    let tables = SyncPolicy::load(p)?.tables();
    journal.capture_for(&tables)?;
    let mut cursor = 0;
    while stage_next(p, stream_device, destination, &mut cursor)? {
        flush_pending(p, remote, stream_device, destination, false)?;
    }
    // A successor can span many segments. Publish evidence only after the
    // entire lineage has drained, including rows deferred by policy.
    if repair_parent(stream_device).is_some()
        && journal.queued_for(destination)? == 0
        && let Some((seq, digest)) = local_journal_heads(&p.db, destination, stream_device)?.pop()
    {
        let marker = format!("vault/journals/{stream_device}/repair-complete");
        if object_if_present(remote.get(&marker))?.is_none() {
            let history = get(p, &state_key(destination, "repairHistory"), json!([]))?;
            remote.put_new(&marker, &serde_json::to_vec(&(seq, digest, history))?)?;
        }
    }
    let recovery_enabled = listing.is_some();
    let mut keys = match listing {
        Some(keys) => keys,
        None => journal_keys(remote)?,
    };
    keys.sort_by_key(|k| {
        k.rsplit('/')
            .next()
            .and_then(|f| f.split('-').nth(1))
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
    });
    let mut repairs = std::collections::HashSet::new();
    let mut gaps = std::collections::HashMap::<String, u64>::new();
    let own_prefix = format!("vault/journals/{stream_device}/");
    for key in keys {
        if key.starts_with(&own_prefix) {
            continue;
        }
        if let Some((device, name)) = key
            .strip_prefix("vault/journals/")
            .and_then(|s| s.split_once('/'))
        {
            let mut fields = name.split('-');
            if let (Some(epoch), Some(seq), Some(hash), None) = (
                fields.next(),
                fields.next().and_then(|v| v.parse::<u64>().ok()),
                fields.next().and_then(|v| v.strip_suffix(".ndjson")),
                fields.next(),
            ) {
                let scoped_device = journal_head_key(destination, device);
                let known = p.db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM journal_heads WHERE (device=? OR device=?) AND epoch=? AND seq=? AND digest=?)",
                    params![device, scoped_device, epoch, seq, hash], |r|r.get::<_,bool>(0))?;
                if recovery_enabled && epoch == "1" {
                    if seq == 1
                        && repair_parent(device).is_some()
                        && ps_sync_byos::safe_cloud_path(&key)
                    {
                        repairs.insert(device.to_owned());
                    }
                    if !known && seq>1 && !p.db.query_row(
                            "SELECT EXISTS(SELECT 1 FROM journal_heads WHERE (device=? OR device=?) AND epoch=1 AND seq=?)",
                            params![device, scoped_device, seq-1], |r|r.get::<_,bool>(0))? {
                        gaps.insert(device.to_owned(),seq);
                        continue;
                    }
                }
                if known {
                    continue;
                }
            }
        }
        let bytes = remote.get(&key)?;
        let tx = p.db.unchecked_transaction()?;
        journal.replay_in(&tx, &key, &bytes, Some(destination))?;
        tx.commit()?;
    }
    // A head alone cannot attest to a multi-segment repair. Verify the
    // completion checkpoint and each direct link, never a sibling prefix.
    for successor in repairs {
        if gaps.is_empty() {
            break;
        }
        let marker = format!("vault/journals/{successor}/repair-complete");
        let Some(bytes) = object_if_present(remote.get(&marker))? else {
            continue;
        };
        if bytes.len() > 32 * 1024 {
            continue;
        }
        type Proof = (i64, String, Vec<(String, u64)>);
        let Ok((seq, digest, history)) = serde_json::from_slice::<Proof>(&bytes) else {
            continue;
        };
        let verified:bool = p.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM journal_heads WHERE device=? AND epoch=1 AND seq=? AND digest=?)",
            params![journal_head_key(destination,&successor),seq,digest], |r|r.get(0))?;
        if seq <= 0 || !verified {
            continue;
        }
        let mut child = successor;
        for (parent, end) in history {
            if repair_parent(&child) != Some(repair_key(&parent).as_str()) {
                break;
            }
            if gaps.get(&parent).is_some_and(|gap| *gap <= end) {
                gaps.remove(&parent);
            }
            child = parent;
        }
    }
    ensure!(gaps.is_empty(), ps_sync_byos::JournalIssue::JournalGap);
    journal.apply_for(&tables)?;
    Ok(())
}

fn local_book_summaries(p: &ps_db::Partition) -> Result<Vec<management::LocalBookSummary>> {
    Ok(originals(p)?
        .into_iter()
        .filter_map(|book| {
            let (hash, _) = book_identity(&book.identity)?;
            Some(management::LocalBookSummary {
                book_id: book.id,
                title: book.title,
                hash: hash.to_owned(),
            })
        })
        .collect())
}

fn extension_listing(remote: &impl Cloud, control: &SyncControl) -> Result<Vec<String>> {
    const STREAMS: [&str; 4] = ["translation", "dictionaries", "fonts", "habits"];
    const MAX_DIRS: usize = 4096;
    let mut dirs = vec!["vault/extensions/v1/".to_owned()];
    let mut seen = std::collections::BTreeSet::new();
    let mut files = Vec::new();
    while let Some(dir) = dirs.pop() {
        control.check_cancelled()?;
        if !seen.insert(dir.clone()) {
            continue;
        }
        if seen.len() > MAX_DIRS {
            anyhow::bail!("extension_listing_incomplete");
        }
        let depth = dir.matches('/').count();
        let keys = match remote.list(&dir) {
            Ok(keys) => keys,
            Err(error) if error.is::<CloudObjectMissing>() => {
                anyhow::bail!("extension_listing_incomplete")
            }
            Err(error) => return Err(error),
        };
        for key in keys {
            if key.ends_with('/') {
                if depth < 5
                    && key.starts_with(&dir)
                    && key != dir
                    && ps_sync_byos::safe_cloud_path(&key)
                    && let Some(rest) = key.strip_prefix("vault/extensions/v1/")
                    && STREAMS.contains(&rest.split('/').next().unwrap_or(""))
                {
                    ensure!(dirs.len() < MAX_DIRS, "extension_listing_incomplete");
                    dirs.push(key);
                }
            } else if key.ends_with(".json")
                && key.starts_with(&dir)
                && ps_sync_byos::safe_cloud_path(&key)
                && extension_key(&key).is_some_and(|(stream, _, _)| STREAMS.contains(&stream))
            {
                ensure!(files.len() < 100_000, "extension_listing_incomplete");
                files.push(key);
            }
        }
    }
    files.sort();
    files.dedup();
    Ok(files)
}

fn extension_key(key: &str) -> Option<(&str, &str, u64)> {
    let rest = key.strip_prefix("vault/extensions/v1/")?;
    let mut parts = rest.splitn(3, '/');
    let stream = parts.next()?;
    let writer = parts.next()?;
    let file = parts.next()?;
    if writer.is_empty() || file.contains('/') {
        return None;
    }
    let (sequence, _) = file.strip_suffix(".json")?.split_once('-')?;
    if sequence.len() != 20 || !sequence.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let sequence = sequence.parse::<u64>().ok()?;
    Some((stream, writer, sequence))
}

// Check continuity before publishing anything. A cached receive cursor can
// otherwise hide a missing middle segment forever. A sparse provider listing
// is recoverable only if the exact acknowledged object still exists.
fn verify_extension_listing(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    control: &SyncControl,
    keys: &mut Vec<String>,
) -> Result<()> {
    let mut previous = None;
    let mut recovered = Vec::new();
    for key in keys.iter() {
        control.check_cancelled()?;
        let (stream, writer, sequence) = extension_key(key).context("segment_invalid")?;
        let digest = key
            .strip_suffix(".json")
            .and_then(|name| name.rsplit_once('/'))
            .and_then(|(_, file)| file.split_once('-'))
            .context("segment_invalid")?
            .1;
        ensure!(
            (1..=i64::MAX as u64).contains(&sequence)
                && digest.len() == 64
                && digest.bytes().all(|b| b.is_ascii_hexdigit()),
            "segment_invalid"
        );
        let prior = match previous {
            Some((s, w, n)) if (s, w) == (stream, writer) => n,
            _ => 0,
        };
        ensure!(sequence > prior, "journal_collision");
        if sequence > prior + 1 {
            ensure!(
                sequence - prior - 1 <= 100_000 - (keys.len() + recovered.len()) as u64,
                "extension_listing_incomplete"
            );
            extensions::ensure_schema(&p.db)?;
            for missing in prior + 1..sequence {
                control.check_cancelled()?;
                let namespace = format!("vault/extensions/v1/{stream}");
                let saved: Option<String> = p.db.query_row(
                    "SELECT digest FROM ext_segment_receipts WHERE destination=?1 AND stream=?2 AND writer=?3 AND sequence=?4
                     UNION ALL SELECT digest FROM ext_upload_receipts WHERE destination=?1 AND stream=?2 AND writer=?3 AND sequence=?4 LIMIT 1",
                    params![destination,namespace,writer,missing],|r|r.get(0)).optional()?;
                let saved = saved.context("journal_gap")?;
                ensure!(
                    saved.len() == 64 && saved.bytes().all(|b| b.is_ascii_hexdigit()),
                    "journal_collision"
                );
                let path = format!("{namespace}/{writer}/{missing:020}-{saved}.json");
                let bytes = object_if_present(remote.get(&path))?.context("journal_gap")?;
                ensure!(
                    format!("{:x}", Sha256::digest(bytes)) == saved,
                    "journal_collision"
                );
                recovered.push(path);
            }
        }
        previous = Some((stream, writer, sequence));
    }
    if !recovered.is_empty() {
        keys.extend(recovered);
        keys.sort_unstable();
    }
    Ok(())
}

// Retain incoming receipts as collision evidence. A missing head invalidates
// only the current snapshot's delivery proof, once per disappearance.
fn verify_received_heads(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    stream: extensions::journal::ExtensionStream,
    keys: &[String],
    control: &SyncControl,
    replayed: bool,
) -> Result<()> {
    let namespace = stream.namespace();
    let mut stmt = p.db.prepare(
        "SELECT writer, sequence, digest FROM ext_stream_checkpoint
         WHERE destination=? AND stream=? AND direction='incoming' AND sequence>0",
    )?;
    let heads = stmt
        .query_map(params![destination, namespace], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, u64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (writer, seq, digest) in heads {
        control.check_cancelled()?;
        let prefix = format!("{namespace}/{writer}/{seq:020}-");
        let path = format!("{prefix}{digest}.json");
        ensure!(
            ps_sync_byos::safe_cloud_path(&path)
                && extension_key(&path).is_some()
                && digest.len() == 64
                && digest.bytes().all(|b| b.is_ascii_hexdigit()),
            "segment_invalid"
        );
        let slot = state_key(
            destination,
            &format!("missingExtension:{namespace}:{writer}"),
        );
        let retired = get(p, &slot, V::Null)?;
        let index = keys.partition_point(|k| k < &prefix);
        if let Some(key) = keys.get(index).filter(|k| k.starts_with(&prefix)) {
            ensure!(key == &path, "journal_collision");
            if !retired.is_null() {
                p.db.execute("DELETE FROM client_settings WHERE key=?", [&slot])?;
            }
        } else if retired != path || replayed {
            if let Some(bytes) = object_if_present(remote.get(&path))? {
                ensure!(
                    format!("{:x}", Sha256::digest(bytes)) == digest,
                    "journal_collision"
                );
                continue;
            }
            let tx = p.db.unchecked_transaction()?;
            extensions::journal::invalidate_confirmations(&p.db, destination, stream)?;
            set(p, &slot, &json!(path))?;
            tx.commit()?;
        }
    }
    Ok(())
}

fn sync_extensions(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    writer: &str,
    policy: ExtensionPolicy,
    control: &SyncControl,
) -> Result<()> {
    let streams = [
        (
            "translation",
            extensions::journal::ExtensionStream::Translation,
        ),
        (
            "dictionaries",
            extensions::journal::ExtensionStream::Dictionaries,
        ),
        ("fonts", extensions::journal::ExtensionStream::Fonts),
        ("habits", extensions::journal::ExtensionStream::Habits),
    ];
    remote.collection("vault/extensions/")?;
    remote.collection("vault/extensions/v1/")?;
    for (name, _) in &streams {
        remote.collection(&format!("vault/extensions/v1/{name}/"))?;
    }
    let mut remote_keys = extension_listing(remote, control)?;
    verify_extension_listing(p, remote, destination, control, &mut remote_keys)?;
    extensions::ensure_schema(&p.db)?;
    let mut writers = std::collections::HashMap::new();
    for (name, stream) in streams {
        control.check_cancelled()?;
        let slot = state_key(destination, &format!("extensions:{writer}:{name}"));
        let mut current = get(p, &slot, json!(writer))?
            .as_str()
            .context("extension writer")?
            .to_owned();
        if let Some((sequence, digest)) =
            extensions::journal::outgoing_checkpoint_head(&p.db, destination, stream, &current)?
        {
            let expected = format!(
                "{}/{current}/{sequence:020}-{digest}.json",
                stream.namespace()
            );
            if remote_keys.binary_search(&expected).is_err() {
                let prefix = format!("{}/{current}/{sequence:020}-", stream.namespace());
                let index = remote_keys.partition_point(|k| k < &prefix);
                ensure!(
                    !remote_keys
                        .get(index)
                        .is_some_and(|k| k.starts_with(&prefix)),
                    "journal_collision"
                );
                match object_if_present(remote.get(&expected))? {
                    Some(bytes) => ensure!(
                        format!("{:x}", Sha256::digest(bytes)) == digest,
                        "journal_collision"
                    ),
                    None => {
                        let tx = p.db.unchecked_transaction()?;
                        extensions::journal::reset_stream_delivery(&p.db, destination, stream)?;
                        current = format!("e{}", Uuid::new_v4().simple());
                        set(p, &slot, &json!(current))?;
                        tx.commit()?;
                    }
                }
            }
        }
        remote.collection(&format!("vault/extensions/v1/{name}/{current}/"))?;
        writers.insert(stream.namespace(), current);
    }
    let capture = || {
        extensions::journal::capture_with_writers(
            &p.db,
            destination,
            |stream| &writers[stream.namespace()],
            policy,
        )
    };
    // Protect unsent local edits before re-enabling a category. A locally
    // replayed receipt cannot confirm delivery to a now missing directory.
    let pending: bool = p.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM ext_pending_apply WHERE destination=?)",
        [destination],
        |r| r.get(0),
    )?;
    let replayed = if pending {
        capture()?;
        extensions::journal::replay_pending(&p.db, destination, policy)? > 0
    } else {
        false
    };
    for (_, stream) in streams {
        verify_received_heads(
            p,
            remote,
            destination,
            stream,
            &remote_keys,
            control,
            replayed,
        )?;
    }
    capture()?;
    for (_, stream) in streams {
        let writer = writers[stream.namespace()].as_str();
        let mut verified_absent = None;
        if let Some(frozen) =
            extensions::journal::frozen_upload(&p.db, destination, stream, writer)?
        {
            control.check_cancelled()?;
            let path = frozen.path()?;
            let remote_bytes = object_if_present(remote.get(&path))?;
            if let Some(ref bytes) = remote_bytes {
                ensure!(bytes == &frozen.bytes()?, "journal_collision");
            } else {
                verified_absent = Some(path);
            }
            extensions::journal::reconcile_frozen(
                &p.db,
                destination,
                &frozen,
                remote_bytes.as_deref(),
                policy,
            )?;
        }
        while let Some(segment) =
            extensions::journal::outgoing_for_policy(&p.db, destination, stream, writer, policy)?
        {
            control.check_cancelled()?;
            let bytes = segment.bytes()?;
            let path = segment.path()?;
            if verified_absent.as_deref() == Some(path.as_str()) {
                remote.put_new(&path, &bytes)?;
            } else {
                match object_if_present(remote.get(&path))? {
                    Some(existing) => ensure!(existing == bytes, "journal_collision"),
                    None => remote.put_new(&path, &bytes)?,
                }
            }
            verified_absent = None;
            extensions::journal::acknowledge(&p.db, destination, &segment)?;
        }
    }
    let mut received = std::collections::HashMap::<(String, String), u64>::new();
    for key in remote_keys {
        control.check_cancelled()?;
        let Some((stream_name, key_writer, sequence)) = extension_key(&key) else {
            continue;
        };
        let stream = match stream_name {
            "translation" => Some(extensions::journal::ExtensionStream::Translation),
            "dictionaries" => Some(extensions::journal::ExtensionStream::Dictionaries),
            "fonts" => Some(extensions::journal::ExtensionStream::Fonts),
            "habits" => Some(extensions::journal::ExtensionStream::Habits),
            _ => None,
        };
        let Some(stream) = stream else {
            continue;
        };
        let scope = (stream_name.to_owned(), key_writer.to_owned());
        let checkpoint = match received.get(&scope) {
            Some(sequence) => *sequence,
            None => {
                let current = extensions::journal::received_checkpoint(
                    &p.db,
                    destination,
                    stream,
                    key_writer,
                )?;
                received.insert(scope.clone(), current);
                current
            }
        };
        if sequence <= checkpoint {
            // Never hide an alternate digest behind a cached sequence.
            let digest: Option<String> = p.db.query_row(
                "SELECT digest FROM ext_segment_receipts WHERE destination=?1 AND stream=?2 AND writer=?3 AND sequence=?4",
                params![destination,stream.namespace(),key_writer,sequence],|r|r.get(0)).optional()?;
            ensure!(
                digest.is_some_and(|d| key.ends_with(&format!("/{sequence:020}-{d}.json"))),
                "journal_collision"
            );
            continue;
        }
        let bytes = remote.get(&key)?;
        extensions::journal::replay_segment(&p.db, destination, &key, &bytes, policy)?;
        received.insert(scope, sequence);
    }
    let key_destination = if policy.encrypted_translation_keys {
        crate::commands::translation_keys::destination(p)?
    } else {
        String::new()
    };
    key_envelopes::sync_extension_envelopes(p, remote, &key_destination, policy, control)
}

fn upload(
    p: &mut ps_db::Partition,
    app: &AppHandle,
    remote: &CloudBackend,
    args: &V,
    status: &mut V,
    destination: &str,
    control: &SyncControl,
) -> Result<SyncOriginalsReport> {
    control.emit(SyncProgressUpdate {
        phase: SyncPhase::Preparing,
        book_id: None,
        book_title: None,
        completed_items: 0,
        total_items: 0,
        completed_bytes: 0,
        total_bytes: 0,
        bytes_per_sec: 0,
        message: "正在准备同步".into(),
    });
    Journal::open(&p.db)?;
    pending_schema(p)?;
    let device = get(p, "device", json!(id()))?;
    set(p, "device", &device)?;
    let device = device.as_str().context("device")?;
    let stream_device_key = state_key(destination, "streamDevice");
    let stream_device = get(p, &stream_device_key, json!(stream_id(device, destination)))?;
    set(p, &stream_device_key, &stream_device)?;
    let stream_device = stream_device.as_str().context("stream device")?;
    control.check_cancelled()?;
    remote.collection("vault/")?;
    remote.collection("vault/journals/")?;
    let (stream_device, listing) = {
        let (stream, keys) = drive_generation(p, remote, destination, stream_device)?;
        (stream, Some(keys))
    };
    deletions::restore_after_wipe(p, remote, destination, control)?;
    install_generation_marker(p, remote, destination, &stream_device, device)?;
    control.emit(SyncProgressUpdate {
        phase: SyncPhase::MetadataUpload,
        book_id: None,
        book_title: None,
        completed_items: 0,
        total_items: 0,
        completed_bytes: 0,
        total_bytes: 0,
        bytes_per_sec: 0,
        message: "正在同步进度与笔记".into(),
    });
    control.check_cancelled()?;
    transfer_listed(p, remote, &stream_device, destination, listing)?;
    let extension_policy = crate::commands::load_extension_policy(p)?;
    sync_extensions(
        p,
        remote,
        destination,
        &stream_device,
        extension_policy,
        control,
    )?;
    set(p, ORIGINALS_DESTINATION, &json!(destination))?;
    // A mobile network transition can be missed while the webview is
    // suspended. Refresh after metadata, before opening any original.
    let fresh_network = native::refresh_mobile_network_snapshot(app);
    let report = if (!management::automatic_sync(args) || fresh_network)
        && management::allow_originals(p, args)?
    {
        let generation = if repair_parent(&stream_device).is_some() {
            stream_device.as_str()
        } else {
            device
        };
        sync_originals_controlled(
            p,
            |uri| open_link(app, uri),
            remote,
            generation,
            destination,
            OriginalSelection::All(args),
            control,
        )?
    } else {
        // Authorized deletion intents must still reconcile when originals
        // upload/download is skipped (metered network or book-file policy off).
        deletions::reconcile(p, remote, destination)?;
        SyncOriginalsReport::default()
    };
    report.omissions.report(status);
    status["lastSyncAt"] = json!(now());
    Ok(report)
}
// Connection-local triggers participate in the restore's own transactions and
// validation savepoints. Rolled-back probes, other writers, and untouched rows
// never enter this set. A metadata insert followed by a repair counts once.
fn track_restore(db: &rusqlite::Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TEMP TABLE byos_written(kind INTEGER,id TEXT,PRIMARY KEY(kind,id)) WITHOUT ROWID",
    )?;
    for (kind, table) in ["local_books", "marks", "shelves"].iter().enumerate() {
        for event in ["INSERT", "UPDATE"] {
            tx.execute_batch(&format!(
                "CREATE TEMP TRIGGER byos_{event}_{table} AFTER {event} ON main.{table}
                 BEGIN INSERT INTO byos_written VALUES({kind},NEW.id) ON CONFLICT DO NOTHING; END;"
            ))?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn stop_tracking(db: &rusqlite::Connection) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    for table in ["local_books", "marks", "shelves"] {
        for event in ["INSERT", "UPDATE"] {
            tx.execute_batch(&format!("DROP TRIGGER temp.byos_{event}_{table}"))?;
        }
    }
    tx.execute_batch("DROP TABLE temp.byos_written")?;
    tx.commit()?;
    Ok(())
}

fn restored_counts(
    db: &rusqlite::Connection,
    failed: &std::collections::BTreeSet<String>,
) -> Result<[usize; 3]> {
    let mut counts = [0; 3];
    let mut stmt = db.prepare(
        "SELECT kind,id FROM temp.byos_written w WHERE
         (kind=0 AND EXISTS(SELECT 1 FROM local_books b WHERE b.id=w.id
            AND b.source_kind IN ('local','personal_cloud') AND b.availability!='quarantine'
            AND b.status!='taken_down' AND NOT EXISTS(SELECT 1 FROM removed_from_shelf WHERE book_id=b.id)))
         OR (kind=1 AND EXISTS(SELECT 1 FROM marks m WHERE m.id=w.id AND m.state='active' AND m.owned=1))
         OR (kind=2 AND EXISTS(SELECT 1 FROM shelves s WHERE s.id=w.id AND s.deleted_at IS NULL))")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let kind: usize = row.get(0)?;
        if kind != 0 || !failed.contains(&row.get::<_, String>(1)?) {
            counts[kind] += 1;
        }
    }
    Ok(counts)
}

// A forged size must fail inside the restore transaction, including at
// the final EOF probe. A plain Read::take would silently truncate.
struct ZipMember<R> {
    inner: R,
    remaining: u64,
}
impl<R: Read> Read for ZipMember<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let max = self.remaining.min(buf.len() as u64) as usize;
        let n = self.inner.read(&mut buf[..max.max(1)])?;
        if n > max || (n == 0 && self.remaining != 0) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "backup expansion mismatch",
            ));
        }
        self.remaining -= n as u64;
        Ok(n)
    }
}

#[derive(Default)]
pub(crate) struct BackupSession {
    pending: Option<(String, Prepared)>,
    undo: Option<(String, ps_sync_byos::NoteUndo)>,
}
struct Prepared {
    file: std::fs::File,
    review: ps_sync_byos::BackupReview,
}

impl Prepared {
    fn read(p: &ps_db::Partition, file: impl Read) -> Result<Self> {
        use std::io::{BufReader, Seek};
        ensure!(p.scope == "device");
        // Freeze the selected bytes once. A changed file or a second system
        // picker can never substitute content after the user's review.
        let mut frozen = tempfile::tempfile_in(&p.dir)?;
        let mut input = BufReader::new(file);
        // The native export is a streaming PSV3 archive. A ZIP may wrap exactly one
        // such archive. No entry names are ever extracted onto the filesystem.
        let mut magic = [0; 4];
        input.read_exact(&mut magic)?;
        let stream = magic.as_slice().chain(input);
        if &magic == b"PSV3" {
            let n = std::io::copy(&mut stream.take(MAX_BACKUP_EXPANDED + 1), &mut frozen)?;
            ensure!(n <= MAX_BACKUP_EXPANDED, "backup too large");
        } else {
            ensure!(&magic == b"PK\x03\x04", "invalid backup");
            // Android content providers are not necessarily seekable.
            let mut tmp = tempfile::tempfile_in(&p.dir)?;
            let size = std::io::copy(&mut stream.take(MAX_BACKUP_INPUT + 1), &mut tmp)?;
            ensure!(size <= MAX_BACKUP_INPUT, "backup ZIP too large");
            tmp.rewind()?;
            let mut zip = zip::ZipArchive::new(tmp)?;
            ensure!(zip.len() == 1, "expected one archive");
            let member = zip.by_index(0)?;
            let expanded = member.size();
            let compressed = member.compressed_size();
            ensure!(
                member.is_file()
                    && member.enclosed_name().is_some()
                    && compressed > 0
                    && compressed <= size
                    && expanded <= MAX_BACKUP_EXPANDED
                    && expanded <= compressed.saturating_mul(MAX_BACKUP_RATIO),
                "invalid archive or expansion budget exceeded"
            );
            let mut reader = ZipMember {
                inner: member,
                remaining: expanded,
            };
            ensure!(std::io::copy(&mut reader, &mut frozen)? == expanded);
        }
        frozen.rewind()?;
        let review = ps_sync_byos::preview_library(p, BufReader::new(&mut frozen))?;
        frozen.rewind()?;
        Ok(Self {
            file: frozen,
            review,
        })
    }
    fn apply(self, p: &mut ps_db::Partition) -> Result<V> {
        track_restore(&p.db)?;
        let result = self.apply_tracked(p);
        stop_tracking(&p.db)?;
        result
    }

    fn apply_tracked(self, p: &mut ps_db::Partition) -> Result<V> {
        let report =
            ps_sync_byos::restore_reviewed(p, std::io::BufReader::new(self.file), &self.review)?;
        let conflicts = report.conflicts;
        let failed = report
            .failed_book_ids
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>();
        let added = restored_counts(&p.db, &failed)?;
        let mut result = json!({
            "restored": true,
            "booksRestored": added[0],
            "marksRestored": added[1],
            "groupsRestored": added[2]
        });
        if !failed.is_empty() {
            result["booksFailed"] = json!(failed.len());
            result["failedBookIds"] = json!(failed);
            result["partial"] = json!(true);
        }
        if !conflicts.is_empty() {
            result["conflicts"] = serde_json::to_value(conflicts)?;
        }
        Ok(result)
    }
}

#[cfg(test)]
pub(crate) fn restore_backup(p: &mut ps_db::Partition, file: impl Read) -> Result<V> {
    Prepared::read(p, file)?.apply(p)
}

impl BackupSession {
    pub fn handle(
        &mut self,
        p: &mut ps_db::Partition,
        request: &V,
        pick: impl FnOnce() -> Result<Option<std::fs::File>>,
    ) -> Result<V> {
        ensure!(p.scope == "device");
        let action = text(request, "action")?;
        let cancelled = json!({"restored":false,"cancelled":true});
        if action == "preview" {
            self.pending = None;
            let Some(file) = pick()? else {
                return Ok(cancelled);
            };
            let prepared = Prepared::read(p, file)?;
            let ticket = id();
            let result = json!({"restored":false,"ticket":ticket,"preview":prepared.review});
            self.pending = Some((ticket, prepared));
            return Ok(result);
        }
        let ticket = text(request, "ticket")?;
        if action == "undo" {
            let (expected, undo) = self.undo.as_ref().context("no import")?;
            ensure!(ticket == expected);
            let removed = undo.undo(p)?;
            let kept = undo.count() - removed;
            self.undo = None;
            return Ok(json!({"restored":false,"undone":removed,"kept":kept}));
        }
        if action == "cancel" && !self.pending.as_ref().is_some_and(|(t, _)| t == ticket) {
            return Ok(cancelled);
        }
        ensure!(
            self.pending.as_ref().is_some_and(|(t, _)| ticket == t),
            "preview expired"
        );
        let (_, prepared) = self.pending.take().context("no preview")?;
        match action {
            "cancel" => Ok(cancelled),
            "restore" => {
                self.undo = None;
                prepared.apply(p)
            }
            "notes" => {
                ensure!(prepared.review.notes.matched > 0, "no exact matches");
                let undo = ps_sync_byos::import_notes(
                    p,
                    std::io::BufReader::new(prepared.file),
                    &prepared.review,
                )?;
                let result = json!({"restored":true,"booksRestored":0,"groupsRestored":0,"marksRestored":undo.count(),"undoTicket":ticket});
                self.undo = Some((ticket.to_owned(), undo));
                Ok(result)
            }
            _ => anyhow::bail!("invalid restore mode"),
        }
    }
}

fn write_backup(p: &ps_db::Partition, app: &AppHandle, include_originals: bool) -> Result<V> {
    ensure!(p.scope == "device");
    let filename = format!("powlshaw-{}.psv3", &now()[..10]);
    let mut out = native::backup_file(app, &filename)?;
    let mut files = Vec::new();
    let mut omissions = Omissions::default();
    if include_originals {
        let mut budget = MAX_BACKUP_EXPANDED;
        for book in originals(p)? {
            if let Some(file) =
                verified_original(p, &book, &mut omissions, |uri| open_link(app, uri))?
            {
                budget = budget
                    .checked_sub(file.path().metadata()?.len() + 8)
                    .context("backup too large")?;
                files.push(file);
            } else if matches!(book.source, Source::Missing) {
                omissions.add(&book, "missing");
            }
        }
    }
    Journal::open(&p.db)?.export(
        &mut out,
        &files.iter().map(Verified::path).collect::<Vec<_>>(),
    )?;
    out.flush()?;
    let mut result = json!({"filename":filename,"bytes":out.metadata()?.len()});
    omissions.report(&mut result);
    Ok(result)
}

// Desktop can cancel at file selection. Mobile publishes from BackupFile::flush.
fn backup_export_error(error: anyhow::Error) -> Result<V> {
    // The desktop picker now returns native::SaveCancelled. Its type is
    // private, so accept its exact public message only outside I/O errors.
    if !error.chain().any(|cause| cause.is::<std::io::Error>())
        && matches!(
            error.root_cause().to_string().as_str(),
            "save_cancelled"
                | "cancelled"
                | "canceled"
                | "user_cancelled"
                | "user_canceled"
                | "Backup export cancelled"
                | "Backup export canceled"
                | "plugin rejected invoke: Backup export cancelled"
                | "plugin rejected invoke: Backup export canceled"
        )
    {
        return Ok(json!({"cancelled":true}));
    }
    Err(error)
}

fn job_trigger(name: &str, a: &V) -> Result<Option<&'static str>> {
    Ok(match name {
        "byos_audit_cloud" => Some("audit"),
        "byos_prune_orphans" => Some("prune"),
        "byos_sync_book" => {
            let _ = text(a, "bookId")?;
            Some("book")
        }
        "byos_delete_cloud_book" => {
            let _ = text(a, "bookId")?;
            Some("delete")
        }
        "byos_trigger_sync" => Some(match a["trigger"].as_str() {
            Some("auto_launch") => "auto_launch",
            Some("auto_debounced") => "auto_debounced",
            None | Some("manual") if a["automatic"] == true => "auto_debounced",
            None | Some("manual") => "manual",
            _ => anyhow::bail!("trigger"),
        }),
        "byos_batch_update_books" if a["action"] == "delete_cloud" => {
            let _ = management::parse_batch_book_ids(a)?;
            Some("delete")
        }
        _ => None,
    })
}

pub fn execute(c: &mut Client, name: &str, a: &V, app: &AppHandle) -> Result<V> {
    management::started()?;
    match name {
        "byos_gdrive_take_pending_callback" => return take_pending_callback(&c.personal, app),
        "byos_gdrive_cancel_auth" | "byos_onedrive_auth_cancel" => {
            return cancel_auth(
                &c.personal,
                &app.state::<crate::State>().drive_auth,
                text(a, "nonce")?,
            );
        }
        // A provider switch retires PKCE even when the new configuration is invalid.
        "byos_configure" | "byos_disconnect" => clear_pending(&c.personal)?,
        _ => {}
    }
    if name == "backup_import_local" {
        return app
            .state::<crate::State>()
            .backups
            .lock()
            .map_err(|_| anyhow::anyhow!("locked"))?
            .handle(&mut c.personal, &a["request"], || native::pick_backup(app));
    }
    let p = &c.personal;
    if name == "backup_export_local" {
        return write_backup(p, app, a["includeOriginals"] == true).or_else(backup_export_error);
    }
    let early_trigger = job_trigger(name, a)?;
    let early_started_at = now();
    let early_started = std::time::Instant::now();
    let early_attempt = if let Some(id) = management::queued_attempt() {
        let account = attempt_account_early(c);
        ensure!(attempts::receipt(p, &account, &id).is_ok(), SyncCancelled);
        if name == "byos_trigger_sync" && management::automatic_sync(a) {
            ensure!(automatic_job_allowed(p, &account, a)?, SyncCancelled);
        }
        Some(id)
    } else if let Some(trigger) = early_trigger {
        Some(management::begin_attempt_early(
            p,
            &attempt_account_early(c),
            "unknown",
            trigger,
        )?)
    } else {
        None
    };
    let mut status = match load_status(p, &c.vault) {
        Ok(status) => status,
        Err(error) => {
            if let Some(attempt) = early_attempt {
                let duration_ms =
                    u64::try_from(early_started.elapsed().as_millis()).unwrap_or(u64::MAX);
                let account = attempt_account_early(c);
                let error = finish_failed_attempt(
                    p,
                    &attempt,
                    &account,
                    &account,
                    "unknown",
                    "preparing",
                    early_trigger.unwrap_or("manual"),
                    &early_started_at,
                    duration_ms,
                    error,
                );
                return Err(error);
            }
            return Err(error);
        }
    };
    if let Some(attempt) = &early_attempt
        && let Err(error) = attempts::bind_provider(p, attempt, &provider_tag(&status))
    {
        let duration_ms = u64::try_from(early_started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let account = attempt_account_early(c);
        let error = finish_failed_attempt(
            p,
            attempt,
            &account,
            &account,
            "unknown",
            "preparing",
            early_trigger.unwrap_or("manual"),
            &early_started_at,
            duration_ms,
            error,
        );
        return Err(error);
    }
    match name {
        "byos_get_status" => {
            let pending = recover_auth(p, app, &app.state::<crate::State>().drive_auth)?;
            if !pending.is_null() {
                status["pendingAuth"] = pending;
            }
            journal_status(p, status)
        }
        "byos_gdrive_finish_auth" | "byos_onedrive_auth_finish" => {
            let connected = finish_auth(
                c,
                a,
                &app.state::<crate::State>().drive_auth,
                if name == "byos_onedrive_auth_finish" {
                    "onedrive"
                } else {
                    "gdrive"
                },
            )?;
            journal_status(&c.personal, connected)
        }
        "byos_configure" => {
            let input = &a["input"];
            let options = configure_options(&status, input)?;
            let provider = text(input, "provider")?;
            if matches!(provider, "gdrive" | "onedrive") {
                // Changing sync options must never replace Drive credentials with IPC input.
                let config = stored_config(&c.vault)?;
                ensure!(config["provider"] == provider && status["provider"] == provider);
                journal_status(p, update_policy(p, status, &options)?)
            } else {
                let _ = cloud(c, app, input)?;
                let endpoint = reqwest::Url::parse(text(input, "endpointUrl")?)?;
                status = connected(provider, endpoint.host_str().context("host")?, &options);
                commit_config(p, &mut c.vault, Some(input.clone()), &status)?;
                journal_status(p, load_status(p, &c.vault)?)
            }
        }
        "byos_test_connection" => {
            let input = &a["input"];
            let backend = if matches!(text(input, "provider")?, "gdrive" | "onedrive") {
                let config = stored_config(&c.vault)?;
                ensure!(config["provider"] == input["provider"]);
                cloud(c, app, &config)?
            } else {
                cloud(c, app, input)?
            };
            match backend {
                CloudBackend::WebDavOrS3(remote) => Ok(match remote.test_connection() {
                    Ok(result) => json!({
                        "ok": true,
                        "latencyMs": result.latency_ms,
                        "detail": result.detail,
                    }),
                    Err(error) => json!({
                        "ok": false,
                        "latencyMs": error.latency_ms,
                        "errorCode": error.error_code,
                        "message": byos_connection_error_message(error.error_code),
                    }),
                }),
                CloudBackend::OneDrive(drive) => {
                    let started = std::time::Instant::now();
                    let r = drive.test_connection().map(|_| ());
                    let latency = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
                    drive_probe_result(r, latency)
                }
                CloudBackend::GoogleDrive(drive) => {
                    let started = std::time::Instant::now();
                    let result = drive.test_connection().map(|_| ());
                    let latency = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
                    drive_probe_result(result, latency)
                }
            }
        }
        "byos_disconnect" => {
            status = empty();
            commit_config(p, &mut c.vault, None, &status)?;
            journal_status(p, load_status(p, &c.vault)?)
        }
        "byos_update_policy" => journal_status(p, update_policy(p, status, &a["policy"])?),
        "byos_list_content" => content_inventory(p, &status),
        "byos_list_history" => management::list_history(p),
        "byos_clear_history" => management::clear_history(p, a),
        "byos_cloud_quota" => {
            let config = stored_config(&c.vault)?;
            let mut value = match cloud(c, app, &config)? {
                CloudBackend::OneDrive(d) => d.quota()?,
                CloudBackend::GoogleDrive(d) => d.quota()?,
                CloudBackend::WebDavOrS3(_) => {
                    let audit = management::list_history(p)?["lastAudit"].clone();
                    let bytes:u64=p.db.query_row("SELECT coalesce(sum(file_size_bytes),0) FROM local_books WHERE local_file_released=0 AND id NOT IN (SELECT book_id FROM removed_from_shelf)",[],|r|r.get(0))?;
                    json!({"lastAudit":audit,"localBytes":bytes,"totalBytes":null,"remainingBytes":null,"usedBytes":null})
                }
            };
            value["provider"] = config["provider"].clone();
            value["checkedAt"] = json!(now());
            Ok(value)
        }
        "byos_diagnose_network" => {
            let provider = text(a, "provider")?;
            if a["checkWrite"] == true {
                management::diagnose_with_options(c, provider, true)
            } else {
                management::diagnose(c, provider)
            }
        }
        "byos_detect_local_proxies" => management::detect_local_proxies(),
        "byos_resolve_all_conflicts" => {
            management::resolve_all_conflicts(p, text(a, "resolution")?)?;
            journal_status(p, status)
        }
        "byos_batch_update_books" => {
            let (book_ids, action) = management::parse_batch_book_ids(a)?;
            if action == "include" || action == "exclude" {
                let mut policy = SyncPolicy::load(p)?;
                for book_id in &book_ids {
                    if action == "exclude" {
                        policy.excluded_book_ids.insert(book_id.clone());
                    } else {
                        policy.excluded_book_ids.remove(book_id);
                    }
                }
                let updated = update_policy(
                    p,
                    status,
                    &json!({ "excludedBookIds": policy.excluded_book_ids }),
                )?;
                return content_inventory(p, &updated);
            }
            delete_target(c, app, &status, &book_ids, early_attempt)
        }
        "byos_trigger_sync"
        | "byos_delete_cloud_book"
        | "byos_sync_book"
        | "byos_audit_cloud"
        | "byos_prune_orphans" => {
            if name == "byos_delete_cloud_book" {
                return delete_target(
                    c,
                    app,
                    &status,
                    &[text(a, "bookId")?.to_owned()],
                    early_attempt,
                );
            }
            let (trigger, target_book_id) = match name {
                "byos_audit_cloud" => ("audit", None),
                "byos_prune_orphans" => ("prune", None),
                "byos_sync_book" => ("book", Some(text(a, "bookId")?.to_owned())),
                _ => {
                    let trigger = match a["trigger"].as_str() {
                        Some("auto_launch") => "auto_launch",
                        Some("auto_debounced") => "auto_debounced",
                        None | Some("manual") if a["automatic"] == true => "auto_debounced",
                        None | Some("manual") => "manual",
                        _ => anyhow::bail!("trigger"),
                    };
                    (trigger, None)
                }
            };
            let control = management::active_control().context("missing job")?;
            let started_at = now();
            let started = std::time::Instant::now();
            let (remote, checkpoint_key, account, provider, attempt) =
                open_target_for_attempt(c, app, &status, trigger, early_attempt)?;
            if name == "byos_audit_cloud" || name == "byos_prune_orphans" {
                let phase = if name == "byos_audit_cloud" {
                    "auditing"
                } else {
                    "pruning"
                };
                let outcome = (|| -> Result<V> {
                    let books = local_book_summaries(&c.personal)?;
                    if name == "byos_audit_cloud" {
                        management::audit_cloud(&c.personal, &remote, &books, &control)
                    } else {
                        management::prune_orphans(&c.personal, &remote, &books, &control)
                    }
                })();
                let value = match outcome {
                    Ok(value) => value,
                    Err(error) => {
                        let duration_ms =
                            u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                        let error = finish_failed_attempt(
                            &c.personal,
                            &attempt,
                            &account,
                            &checkpoint_key,
                            &provider,
                            phase,
                            trigger,
                            &started_at,
                            duration_ms,
                            error,
                        );
                        return Err(error);
                    }
                };
                let bytes_transferred = value["bytesTransferred"].as_u64().unwrap_or(0);
                let update = attempts::AttemptUpdate {
                    phase,
                    ..attempts::AttemptUpdate::success()
                };
                let value =
                    match commit_attempt_success(&c.personal, &attempt, update, value, false) {
                        Ok(value) => value,
                        Err(error) => {
                            let duration_ms =
                                u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                            let error = finish_failed_attempt(
                                &c.personal,
                                &attempt,
                                &account,
                                &checkpoint_key,
                                &provider,
                                phase,
                                trigger,
                                &started_at,
                                duration_ms,
                                error,
                            );
                            return Err(error);
                        }
                    };
                if name == "byos_prune_orphans" {
                    let duration_ms =
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                    let _ = management::append_history_for_account(
                        &c.personal,
                        &account,
                        management::SyncHistoryEntry {
                            id: attempt.clone(),
                            started_at,
                            finished_at: now(),
                            duration_ms,
                            trigger: "prune".into(),
                            outcome: "success".into(),
                            uploaded_books: 0,
                            downloaded_books: 0,
                            bytes_transferred,
                            conflicts_count: 0,
                            omitted_count: 0,
                            error_summary: None,
                        },
                    );
                }
                return Ok(value);
            }
            if let Some(target_book_id) = target_book_id {
                let outcome = (|| -> Result<SyncOriginalsReport> {
                    let device = get(&c.personal, "device", json!(id()))?;
                    set(&c.personal, "device", &device)?;
                    let device = device.as_str().context("device")?;
                    let stream_device = get(
                        &c.personal,
                        &state_key(&checkpoint_key, "streamDevice"),
                        json!(stream_id(device, &checkpoint_key)),
                    )?;
                    control.check_cancelled()?;
                    install_generation_marker(
                        &c.personal,
                        &remote,
                        &checkpoint_key,
                        stream_device.as_str().context("stream device")?,
                        device,
                    )?;
                    let generation = stream_device
                        .as_str()
                        .filter(|s| repair_parent(s).is_some())
                        .unwrap_or(device)
                        .to_owned();
                    set(&c.personal, ORIGINALS_DESTINATION, &json!(&checkpoint_key))?;
                    sync_originals_controlled(
                        &mut c.personal,
                        |uri| open_link(app, uri),
                        &remote,
                        &generation,
                        &checkpoint_key,
                        OriginalSelection::One(&target_book_id),
                        &control,
                    )
                })();
                let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                let report = match outcome {
                    Ok(report) => report,
                    Err(error) => {
                        let error = finish_failed_attempt(
                            &c.personal,
                            &attempt,
                            &account,
                            &checkpoint_key,
                            &provider,
                            "originals",
                            "book",
                            &started_at,
                            duration_ms,
                            error,
                        );
                        return Err(error);
                    }
                };
                let omitted = report.omissions.books.len();
                // Replace this book's omissions even if no prior array existed.
                let mut kept = Omissions::default();
                if let Some(items) = status["omittedBooks"].as_array() {
                    for item in items {
                        if item["bookId"].as_str() != Some(&target_book_id) {
                            kept.books.push(item.clone());
                        }
                    }
                }
                for item in &report.omissions.books {
                    kept.books.push(item.clone());
                }
                kept.report(&mut status);
                status["lastSyncAt"] = json!(now());
                let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

                let CommittedSync {
                    status: next_status,
                    inventory: next_inventory,
                    partial,
                    conflicts_count,
                } = commit_sync_report(&c.personal, &attempt, &account, status, &report, true)
                    .map_err(|error| {
                        finish_failed_attempt(
                            &c.personal,
                            &attempt,
                            &account,
                            &checkpoint_key,
                            &provider,
                            "database",
                            "book",
                            &started_at,
                            duration_ms,
                            error,
                        )
                    })?;

                let _ = management::append_history_for_account(
                    &c.personal,
                    &account,
                    management::SyncHistoryEntry {
                        id: attempt.clone(),
                        started_at,
                        finished_at: now(),
                        duration_ms,
                        trigger: "book".into(),
                        outcome: if partial { "partial" } else { "success" }.into(),
                        uploaded_books: report.uploaded_books,
                        downloaded_books: report.downloaded_books,
                        bytes_transferred: report.bytes_transferred,
                        conflicts_count,
                        omitted_count: omitted,
                        error_summary: None,
                    },
                );
                return Ok(json!({ "status": next_status, "inventory": next_inventory }));
            }
            let result = upload(
                &mut c.personal,
                app,
                &remote,
                a,
                &mut status,
                &checkpoint_key,
                &control,
            );
            let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            match result {
                Ok(report) => {
                    let CommittedSync {
                        status: next_status,
                        inventory: _,
                        partial,
                        conflicts_count,
                    } = commit_sync_report(&c.personal, &attempt, &account, status, &report, false)
                        .map_err(|error| {
                            finish_failed_attempt(
                                &c.personal,
                                &attempt,
                                &account,
                                &checkpoint_key,
                                &provider,
                                "database",
                                trigger,
                                &started_at,
                                duration_ms,
                                error,
                            )
                        })?;
                    let omitted_count = report.omissions.books.len();
                    let _ = management::append_history_for_account(
                        &c.personal,
                        &account,
                        management::SyncHistoryEntry {
                            id: attempt.clone(),
                            started_at,
                            finished_at: now(),
                            duration_ms,
                            trigger: trigger.into(),
                            outcome: if partial { "partial" } else { "success" }.into(),
                            uploaded_books: report.uploaded_books,
                            downloaded_books: report.downloaded_books,
                            bytes_transferred: report.bytes_transferred,
                            conflicts_count,
                            omitted_count,
                            error_summary: None,
                        },
                    );
                    Ok(next_status)
                }
                Err(error) => {
                    let error = finish_failed_attempt(
                        &c.personal,
                        &attempt,
                        &account,
                        &checkpoint_key,
                        &provider,
                        &management::current_phase(),
                        trigger,
                        &started_at,
                        duration_ms,
                        error,
                    );
                    Err(error)
                }
            }
        }
        "byos_resolve_conflict" => {
            let key = text(a, "conflictId")?;
            let journal = Journal::open(&p.db)?;
            match text(a, "resolution")? {
                "keep_both" => journal.keep_both(key)?,
                "keep_local" => journal.resolve_mark(key, false)?,
                "keep_remote" => journal.resolve_mark(key, true)?,
                _ => anyhow::bail!("resolution"),
            }
            journal_status(p, status)
        }
        _ => anyhow::bail!("operation"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn take_verifier(
        p: &ps_db::Partition,
        auth: &DriveAuth,
        nonce: &str,
        code: &str,
        at: i64,
    ) -> Result<(String, u64, V)> {
        let state = get(p, PKCE_KEY, V::Null)?;
        claim_verifier(p, auth, &state, "gdrive", nonce, code, at)
    }

    fn onedrive_pending(direct: bool, target: &str, created: i64) -> V {
        let mut record = json!({
            "provider":"onedrive", "nonce":"expected01234567", "verifier":"fixture",
            "returnTo":target, "createdAtMs":created, "authMode":"relay"
        });
        if direct {
            record["authMode"] = json!("direct_pkce");
            record["customClientId"] = json!("11111111-2222-3333-4444-555555555555");
        }
        record
    }

    #[cfg(desktop)]
    #[test]
    fn onedrive_loopback_and_mobile_callbacks_are_bound_to_their_mode() -> Result<()> {
        let target = "http://127.0.0.1:49152/oauth/onedrive";
        for direct in [false, true] {
            let nonce = pending_nonce(&onedrive_pending(direct, target, now_ms()))?;
            let (key, other) = if direct {
                ("state", "nonce")
            } else {
                ("nonce", "state")
            };
            let parse = |query: &str| {
                callback::parse(
                    &format!("GET /oauth/onedrive?{query} HTTP/1.1"),
                    49152,
                    &nonce,
                )
            };
            let query = format!("{key}=expected01234567");
            assert!(parse(&format!("{query}&code=a%2Fb%2Bc"))?.1);
            assert!(!parse(&format!("{query}&error=access_denied"))?.1);
            assert_eq!(
                parse(&format!("{query}&code=c&session_state=s")).is_ok(),
                direct
            );
            assert_eq!(
                parse(&format!(
                    "{query}&error=denied&error_description=no+consent"
                ))
                .is_ok(),
                direct
            );
            for invalid in [
                format!("{key}=previous01234567&code=c"),
                format!("{other}=expected01234567&code=c"),
                format!("{query}&{other}=expected01234567&code=c"),
                format!("{query}&{query}&code=c"),
                format!("{query}&code=c&error=denied"),
                format!("{query}&error=a&error=b"),
                format!("{query}&code=c&extra=x"),
                format!("{query}&code=c&error_description=bad"),
            ] {
                assert!(parse(&invalid).is_err());
            }
            let timeout = callback::failure_url(49152, "onedrive", &nonce, true);
            assert_eq!(
                callback_result(&reqwest::Url::parse(&timeout)?)?,
                (nonce.clone(), false)
            );
            assert!(timeout.ends_with("error=onedrive_invalid_state"));
            let mobile = "com.powlshaw.app://oauth/onedrive";
            let expected = pending_nonce(&onedrive_pending(direct, mobile, now_ms()))?;
            for result in ["code=c", "error=access_denied"] {
                let url = reqwest::Url::parse(&format!("{mobile}?{query}&{result}"))?;
                assert_eq!(native::mobile_oauth_nonce(&url).as_ref(), Some(&expected));
            }
            if direct {
                assert_eq!(expected, "direct_pkce:mobile:expected01234567");
                assert_eq!(nonce, "direct_pkce:49152:expected01234567");
                let wrong = reqwest::Url::parse(
                    "com.powlshaw.app://oauth/gdrive?state=expected01234567&code=c",
                )?;
                assert!(native::mobile_oauth_nonce(&wrong).is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn onedrive_restart_claims_only_the_matching_pkce_record_once() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let target = "com.powlshaw.app://oauth/onedrive";
        for direct in [false, true] {
            let at = now_ms();
            let record = onedrive_pending(direct, target, at);
            set(&p, PKCE_KEY, &record)?;
            let auth = DriveAuth::default();
            let nonce = pending_nonce(&record)?;
            let metadata = pending_metadata(&p, &auth, at + 1, |_, restored, _| {
                assert_eq!(restored, nonce);
                Ok(())
            })?;
            assert_eq!(metadata["provider"], "onedrive");
            assert_eq!(metadata["nonce"], nonce);
            assert_eq!(native::pending_oauth_metadata(&p)?.unwrap()["nonce"], nonce);
            assert!(metadata.get("verifier").is_none());
            let claim = |provider, received: &str| {
                claim_verifier(&p, &auth, &record, provider, received, "code", at + 2)
            };
            let wrong_mode = pending_nonce(&onedrive_pending(!direct, target, at))?;
            assert!(claim("gdrive", &nonce).is_err());
            assert!(claim("onedrive", &wrong_mode).is_err());
            assert!(claim("onedrive", &nonce.replace("expected", "previous")).is_err());
            assert_eq!(get(&p, PKCE_KEY, V::Null)?, record);
            let mut replacement = record.clone();
            replacement["verifier"] = json!("replacement");
            set(&p, PKCE_KEY, &replacement)?;
            assert!(claim("onedrive", &nonce).is_err());
            assert_eq!(get(&p, PKCE_KEY, V::Null)?, replacement);
            set(&p, PKCE_KEY, &record)?;
            let (verifier, generation, _) = claim("onedrive", &nonce)?;
            assert_eq!(verifier, "fixture");
            assert!(claim("onedrive", &nonce).is_err());
            auth.commit(generation, || Ok(()))?;
            assert!(!auth.accepts_callback(&nonce));
        }
        Ok(())
    }

    #[test]
    fn onedrive_cancel_denial_and_expiry_retire_late_callbacks() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        for direct in [false, true] {
            for expired in [false, true] {
                let at = now_ms();
                let target = "com.powlshaw.app://oauth/onedrive";
                let record = onedrive_pending(direct, target, at);
                let nonce = pending_nonce(&record)?;
                let auth = DriveAuth::default();
                let generation = auth.invalidate(None)?.unwrap();
                auth.begin(generation, &nonce, at + 300_000)?;
                set(&p, PKCE_KEY, &record)?;
                if expired {
                    assert!(
                        claim_verifier(
                            &p,
                            &auth,
                            &record,
                            "onedrive",
                            &nonce,
                            "code",
                            at + 300_000
                        )
                        .is_err()
                    );
                } else {
                    let key = if direct { "state" } else { "nonce" };
                    let url = reqwest::Url::parse(&format!(
                        "{target}?{key}=expected01234567&error=access_denied"
                    ))?;
                    let (received, success) = callback_result(&url)?;
                    assert!(!success);
                    auth.before_lock("byos_onedrive_auth_cancel", &json!({"nonce": received}))?;
                    cancel_auth(&p, &auth, &received)?;
                }
                assert!(get(&p, PKCE_KEY, V::Null)?.is_null());
                assert!(auth.check(generation).is_err());
                assert!(!auth.accepts_callback(&nonce));
                assert!(
                    claim_verifier(&p, &auth, &record, "onedrive", &nonce, "late", at + 1).is_err()
                );
            }
        }
        Ok(())
    }

    #[test]
    fn drive_authorization_requires_the_same_relay_even_after_refresh() -> Result<()> {
        for provider in ["onedrive", "gdrive"] {
            let mut config =
                json!({"provider":provider,"relayOrigin":"https://mirror.example.org:8443"});
            update_token(
                &mut config,
                &json!({"refreshToken":"test","accessToken":"test","expiresIn":60}),
                0,
            )?;
            check_relay_origin(&config, "https://mirror.example.org:8443")?;
            let error = check_relay_origin(&config, "https://mirror.example.org").unwrap_err();
            assert_eq!(
                crate::request_error_code("byos_sync", &error),
                "invalid_grant"
            );
            assert!(check_relay_origin(&config, "https://other.example.org:8443").is_err());
            assert!(check_relay_origin(&json!({}), "https://other.example.org").is_err());
        }
        Ok(())
    }

    #[test]
    fn drive_refresh_builds_an_anonymous_request_at_the_custom_origin() -> Result<()> {
        let api = drive_refresh_client("https://mirror.example.org:8443/")?;
        let request = api
            .request("POST", "/api/mobile/byos/gdrive/token")?
            .build()?;
        assert_eq!(
            request.url().as_str(),
            "https://mirror.example.org:8443/api/mobile/byos/gdrive/token"
        );
        assert!(
            !request
                .headers()
                .contains_key(reqwest::header::AUTHORIZATION)
        );
        assert!(drive_refresh_client("http://mirror.example.org").is_err());
        Ok(())
    }

    #[test]
    fn drive_start_and_probe_keep_public_relay_errors() {
        use reqwest::StatusCode;

        // Match remote::response: an ApiError context over the transport failure.
        let decoded = |status, code: &str| {
            let failure = HttpFailure {
                status,
                code: code.to_owned(),
                retry_after_sec: Some(12),
            };
            let public = crate::remote::ApiError(failure.to_string());
            anyhow::Error::new(failure).context(public)
        };
        for (status, code, expected) in [
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "gdrive_not_configured",
                "gdrive_not_configured",
            ),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "gdrive_client_mismatch",
                "gdrive_client_mismatch",
            ),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                "gdrive_secret_invalid",
                "gdrive_secret_invalid",
            ),
            (
                StatusCode::BAD_GATEWAY,
                "gdrive_unavailable",
                "gdrive_unavailable",
            ),
            (
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "rate_limited:12",
            ),
            (StatusCode::UNAUTHORIZED, "invalid_grant", "invalid_grant"),
            (StatusCode::BAD_GATEWAY, "internal_error", "internal_error"),
        ] {
            let start = drive_start_error(decoded(status, code));
            assert_eq!(
                crate::request_error_code("byos_gdrive_start_auth", &start),
                expected
            );
            let retry = decoded(status, code).context("Drive retry after 401");
            let probe = drive_probe_result(Err(retry), 7).unwrap_err();
            assert_eq!(
                crate::request_error_code("byos_test_connection", &probe),
                expected
            );
        }
        let legacy = drive_start_error(decoded(StatusCode::SERVICE_UNAVAILABLE, "internal_error"));
        assert_eq!(
            crate::request_error_code("byos_gdrive_start_auth", &legacy),
            "gdrive_not_configured"
        );
    }

    #[cfg(desktop)]
    #[test]
    fn listener_errors_are_nonce_bound_and_retired_with_the_attempt() -> Result<()> {
        let auth = DriveAuth::default();
        let nonce = "expected01234567";
        let generation = auth.invalidate(None)?.unwrap();
        auth.begin(generation, nonce, i64::MAX)?;
        let failure = callback::failure_url(49152, "gdrive", nonce, false);
        let url = reqwest::Url::parse(&failure)?;
        assert_eq!(callback_result(&url)?, (nonce.to_owned(), false));
        assert!(failure.ends_with("error=gdrive_unavailable"));
        assert!(
            callback::failure_url(49152, "gdrive", nonce, true)
                .ends_with("error=gdrive_invalid_state")
        );
        auth.cache_callback(generation, &failure)?;
        assert_eq!(auth.take_callback(nonce)?, Some(failure.clone()));
        assert!(auth.take_callback(nonce)?.is_none());
        let next = auth.invalidate(None)?.unwrap();
        auth.begin(next, "next012345678901", i64::MAX)?;
        assert!(auth.cache_callback(generation, &failure).is_err());
        assert!(auth.take_callback("next012345678901")?.is_none());
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn callback_requires_one_matching_nonce_and_one_result() -> Result<()> {
        let parse = |path: &str| {
            callback::parse(&format!("GET {path} HTTP/1.1"), 49152, "expected01234567")
        };
        let path = "/oauth/gdrive?code=a%2Fb%2Bc&nonce=expected01234567";
        assert_eq!(
            parse(path)?,
            (format!("http://127.0.0.1:49152{path}"), true)
        );
        assert!(!parse("/oauth/gdrive?nonce=expected01234567&error=access_denied")?.1);
        for invalid in [
            "/other?code=a&nonce=expected01234567",
            "/oauth/gdrive?code=a&nonce=previous01234567",
            "/oauth/gdrive?code=a&nonce=expected01234567&error=x",
            "/oauth/gdrive?code=a&nonce=expected01234567&nonce=expected01234567",
            "/oauth/gdrive?nonce=expected01234567",
            "/oauth/gdrive?nonce=expected01234567&code=%00",
            "/oauth/gdrive?nonce=expected01234567&code=%xz",
            "/oauth/gdrive?nonce=expected01234567&code=a#fragment",
        ] {
            assert!(parse(invalid).is_err());
        }
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn probes_do_not_consume_the_desktop_callback() -> Result<()> {
        let nonce = "expected01234567";
        let auth = DriveAuth::default();
        let generation = auth
            .before_lock("byos_gdrive_start_auth", &V::Null)?
            .unwrap();
        auth.begin(generation, nonce, i64::MAX)?;
        let read = |mut bytes: &[u8]| {
            callback::read_request(&mut bytes, 49152, nonce, || auth.check(generation).is_ok())
        };
        for probe in [
            "",
            "GET /favicon.ico HTTP/1.1\r\n\r\n",
            "invalid\r\n\r\n",
            "GET /oauth/gdrive?nonce=previous01234567&code=x HTTP/1.1\r\n\r\n",
            "GET /oauth/gdrive?nonce=expected01234567&code=x HTTP/1.1\r\n",
        ] {
            assert!(read(probe.as_bytes()).is_err());
        }
        let (url, _) = read(b"GET /oauth/gdrive?nonce=expected01234567&code=x HTTP/1.1\r\n\r\n")?;
        auth.cache_callback(generation, &url)?;
        assert!(auth.take_callback("previous01234567")?.is_none());
        assert_eq!(auth.take_callback(nonce)?, Some(url));
        assert!(auth.take_callback(nonce)?.is_none());
        let next = auth
            .before_lock("byos_gdrive_start_auth", &V::Null)?
            .unwrap();
        auth.begin(next, "next", i64::MAX)?;
        auth.cache_callback(next, "new")?;
        assert!(auth.cache_callback(generation, "stale").is_err());
        assert_eq!(auth.take_callback("next")?.as_deref(), Some("new"));
        Ok(())
    }

    #[test]
    fn mobile_callback_has_exact_target_and_one_result() -> Result<()> {
        for target in [
            "https://oauth/gdrive",
            "com.powlshaw.app://oauth.example/gdrive",
            "com.powlshaw.app://user@oauth/gdrive",
            "com.powlshaw.app://oauth:123/gdrive",
            "com.powlshaw.app://oauth/gdrive/other",
        ] {
            let url = reqwest::Url::parse(&format!("{target}?nonce=expected01234567&code=x"))?;
            assert!(native::mobile_oauth_nonce(&url).is_none());
        }
        let url = reqwest::Url::parse(
            "com.powlshaw.app://oauth/gdrive?nonce=expected01234567&error=denied",
        )?;
        assert_eq!(
            native::mobile_oauth_nonce(&url).as_deref(),
            Some("expected01234567")
        );
        Ok(())
    }

    #[test]
    fn auth_start_exposes_only_the_nonce_and_deadline() -> Result<()> {
        assert_eq!(
            crate::fields("byos_gdrive_start_auth"),
            Some(["syncBookFiles", "autoSyncOnLaunch"].as_slice())
        );
        let created = 100;
        let expires_at_ms = pending_expiry(&json!({"createdAtMs":created}), created).unwrap();
        let start = ByosGdriveAuthStart {
            started: true,
            nonce: "current".to_owned(),
            expires_at_ms,
        };
        assert_eq!(
            serde_json::to_value(start)?,
            json!({"started":true,"nonce":"current","expiresAtMs":300_100})
        );
        Ok(())
    }

    #[test]
    fn cancel_ipc_requires_a_nonempty_string_nonce() -> Result<()> {
        let command = "byos_gdrive_cancel_auth";
        assert_eq!(crate::fields(command), Some(["nonce"].as_slice()));
        let auth = DriveAuth::default();
        let generation = auth
            .before_lock("byos_gdrive_start_auth", &json!({}))?
            .unwrap();
        auth.begin(generation, "current", i64::MAX)?;
        for args in [
            json!({}),
            json!({"nonce": null}),
            json!({"nonce": 42}),
            json!({"nonce": " "}),
            json!({"input": {"nonce": "current"}}),
        ] {
            assert!(auth.before_lock(command, &args).is_err());
            auth.check(generation)?;
        }
        auth.before_lock(command, &json!({"nonce": "current"}))?;
        assert!(auth.check(generation).is_err());
        Ok(())
    }

    #[test]
    fn stale_deletes_cannot_retire_a_replacement_even_if_one_field_matches() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let auth = DriveAuth::default();
        let created = now_ms();
        let original = json!({"nonce":"before","createdAtMs":created,"verifier":"fixture"});
        set(&p, PKCE_KEY, &original)?;
        let snapshot = get(&p, PKCE_KEY, V::Null)?;
        for (nonce, stamp) in [("after", created), ("before", created + 1)] {
            let replacement = json!({"nonce":nonce,"createdAtMs":stamp,"verifier":"fixture"});
            let generation = auth.invalidate(None)?.unwrap();
            auth.begin(generation, nonce, stamp + 300_000)?;
            set(&p, PKCE_KEY, &replacement)?;
            retire_pending(&p, &auth, text(&snapshot, "nonce")?, created)?;
            assert!(!delete_pending(&p, "before", created)?);
            assert_eq!(get(&p, PKCE_KEY, V::Null)?, replacement);
            auth.check(generation)?;
            assert!(auth.accepts_callback(nonce));
            assert!(
                auth.exchange(nonce, stamp + 300_000, || delete_pending(
                    &p, "before", created
                ))
                .is_err()
            );
            auth.check(generation)?;
        }
        Ok(())
    }

    #[test]
    fn cold_cancel_and_failed_consumption_cannot_publish_a_stale_attempt() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let auth = DriveAuth::default();
        let created = now_ms();
        assert!(
            auth.exchange("stale", created + 300_000, || Ok(false))
                .is_err()
        );
        assert!(auth.attempt()?.is_none());
        let nonce = "cold-start-01234567";
        set(
            &p,
            PKCE_KEY,
            &json!({"nonce":nonce,"createdAtMs":created,"verifier":"fixture"}),
        )?;
        assert!(
            auth.before_lock("byos_gdrive_cancel_auth", &json!({"nonce":nonce}))?
                .is_none()
        );
        let (_, generation, _) = take_verifier(&p, &auth, nonce, "result", created)?;
        cancel_auth(&p, &auth, nonce)?;
        assert!(auth.check(generation).is_err());
        assert!(auth.attempt()?.is_none());
        Ok(())
    }

    #[test]
    fn cancellation_during_recovery_suppresses_both_listener_outcomes() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let created = now_ms();
        let nonce = "resume0123456789";
        for failed in [false, true] {
            let auth = DriveAuth::default();
            set(
                &p,
                PKCE_KEY,
                &json!({"nonce":nonce,"createdAtMs":created,"verifier":"fixture"}),
            )?;
            let pending = pending_metadata(&p, &auth, created + 1, |_, n, _| {
                cancel_auth(&p, &auth, n)?;
                ensure!(!failed, "listener setup failed after cancellation");
                Ok(())
            })?;
            assert!(pending.is_null());
            assert!(get(&p, PKCE_KEY, V::Null)?.is_null());
        }
        Ok(())
    }

    #[test]
    fn failed_listener_recovery_retires_the_pending_attempt() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let auth = DriveAuth::default();
        let created = now_ms();
        let nonce = "resume0123456789";
        set(
            &p,
            PKCE_KEY,
            &json!({"nonce":nonce,"createdAtMs":created,"verifier":"fixture"}),
        )?;
        let error = pending_metadata(&p, &auth, created + 1, |_, _, _| {
            Err(crate::remote::ApiError("gdrive_unavailable".into()).into())
        })
        .unwrap_err();
        assert_eq!(
            crate::request_error_code("byos_get_status", &error),
            "gdrive_unavailable"
        );
        assert!(get(&p, PKCE_KEY, V::Null)?.is_null());
        assert!(!auth.accepts_callback(nonce));
        Ok(())
    }

    #[test]
    fn cold_start_restores_only_public_attempt_data_and_consumes_once() -> Result<()> {
        let root = tempfile::tempdir()?;
        let created = now_ms();
        let nonce = "resume0123456789";
        let options = configure_options(
            &json!({"syncBookFiles":true,"autoSyncMode":"smart"}),
            &json!({"syncBookFiles":false,"autoSyncOnLaunch":false}),
        )?;
        {
            let p = ps_db::Partition::open(root.path(), "device")?;
            prepare(&p)?;
            set(
                &p,
                PKCE_KEY,
                &json!({"nonce":nonce,"createdAtMs":created,"verifier":"fixture",
                "returnTo":"private","options":options}),
            )?;
        }
        let p = ps_db::Partition::open(root.path(), "device")?;
        let auth = DriveAuth::default();
        let metadata = pending_metadata(&p, &auth, created + 1, |_, n, deadline| {
            assert_eq!(n, nonce);
            assert_eq!(deadline, created + 300_000);
            Ok(())
        })?;
        assert_eq!(
            metadata,
            json!({"nonce":nonce,"expiresAtMs":created+300_000,
            "syncBookFiles":false,"autoSyncOnLaunch":false,"autoSyncMode":"off"})
        );
        assert_eq!(
            metadata,
            pending_metadata(&p, &auth, created + 2, |_, _, _| panic!("second listener"))?
        );
        assert!(!auth.accepts_callback("stale"));
        let (_, generation, saved) = take_verifier(&p, &auth, nonce, "result", created + 3)?;
        assert_eq!(saved, options);
        assert!(take_verifier(&p, &auth, nonce, "result", created + 4).is_err());
        cancel_auth(&p, &auth, nonce)?;
        assert!(auth.commit(generation, || panic!("cancelled")).is_err());

        let fresh = DriveAuth::default();
        set(
            &p,
            PKCE_KEY,
            &json!({"nonce":nonce,"createdAtMs":created,"verifier":"fixture"}),
        )?;
        assert!(
            pending_metadata(&p, &fresh, created + 300_000, |_, _, _| panic!("expired"))
                .unwrap()
                .is_null()
        );
        assert!(get(&p, PKCE_KEY, V::Null)?.is_null());
        Ok(())
    }

    #[test]
    fn reconnect_recovers_both_crash_windows_and_real_conflicts() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let mut vault = ps_keystore::MemoryStore::default();
        let config = json!({"provider":"gdrive","privateField":"must_stay_in_vault"});
        let mut status = connected("gdrive", "Drive", &config);
        status["syncBookFiles"] = json!(true);
        let intent = config_intent("new", &status);
        assert!(!intent.to_string().contains("must_stay_in_vault"));
        set(&p, COMMIT_KEY, &intent)?;
        assert_eq!(load_status(&p, &vault)?, empty());
        set(&p, COMMIT_KEY, &intent)?;
        vault.set(
            CONFIG_KEY,
            &json!({"provider":"gdrive","byosRevision":"new"}).to_string(),
        )?;
        assert_eq!(load_status(&p, &vault)?, status);
        assert!(get(&p, COMMIT_KEY, V::Null)?.is_null());
        set(&p, COMMIT_KEY, &config_intent("not-written", &empty()))?;
        assert_eq!(load_status(&p, &vault)?, status);
        set(&p, COMMIT_KEY, &config_intent("removed", &empty()))?;
        vault.remove(CONFIG_KEY)?;
        assert_eq!(load_status(&p, &vault)?, empty());
        p.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','first',1)",
            [],
        )?;
        Journal::open(&p.db)?.capture_local()?;
        let conflict = json!({"id":"unresolved","entityLabel":"note","bookTitle":"",
            "localText":"first","remoteText":"second","localUpdatedAt":"1","remoteUpdatedAt":"2"});
        p.db.execute(
            "INSERT INTO journal_conflicts SELECT id,? FROM journal_ops WHERE live=1 LIMIT 1",
            [conflict.to_string()],
        )?;
        commit_config(&p, &mut vault, Some(config), &status)?;
        let restored = journal_status(&p, load_status(&p, &vault)?)?;
        assert_eq!(restored["conflicts"], json!([conflict]));
        assert!(!restored.to_string().contains("must_stay_in_vault"));
        Ok(())
    }

    #[test]
    fn pkce_state_is_single_use_and_time_bounded() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = ps_db::Partition::open(dir.path(), "device")?;
        prepare(&p)?;
        let pending = json!({"nonce":"match", "verifier":"test", "createdAtMs":1});
        for (time, valid) in [(1, true), (300_000, true), (300_001, false), (0, false)] {
            let auth = DriveAuth::default();
            set(&p, PKCE_KEY, &pending)?;
            assert!(take_verifier(&p, &auth, "mismatch", "x", 2).is_err());
            for code in ["", " ", "a\nb", &"x".repeat(2049)] {
                assert!(take_verifier(&p, &auth, "match", code, 2).is_err());
            }
            assert_eq!(get(&p, PKCE_KEY, V::Null)?, pending);
            assert_eq!(take_verifier(&p, &auth, "match", "x", time).is_ok(), valid);
            assert!(take_verifier(&p, &auth, "match", "x", 2).is_err());
        }
        Ok(())
    }

    #[test]
    fn cancellation_matches_both_pending_and_in_flight_nonces() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = ps_db::Partition::open(dir.path(), "device")?;
        prepare(&p)?;
        let auth = DriveAuth::default();
        let created = now_ms();
        let pending = json!({"nonce":"current", "verifier":"test", "createdAtMs":created});
        let cancel = |nonce| -> Result<()> {
            auth.before_lock("byos_gdrive_cancel_auth", &json!({"nonce":nonce}))?;
            cancel_auth(&p, &auth, nonce)?;
            Ok(())
        };
        set(&p, PKCE_KEY, &pending)?;
        cancel("current")?;
        assert!(get(&p, PKCE_KEY, V::Null)?.is_null());
        let generation = auth
            .before_lock("byos_gdrive_start_auth", &V::Null)?
            .unwrap();
        auth.begin(generation, "current", created + 300_000)?;
        set(&p, PKCE_KEY, &pending)?;
        cancel("stale")?;
        assert!(auth.accepts_callback("current"));
        assert!(!auth.accepts_callback("stale"));
        let (_, exchange, _) = take_verifier(&p, &auth, "current", "code", created)?;
        assert!(auth.check(generation).is_err());
        cancel("stale")?;
        auth.check(exchange)?;
        cancel("current")?;
        assert!(
            auth.commit(exchange, || panic!("cancelled exchange persisted"))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn replacement_blocks_old_commits_before_provider_validation() -> Result<()> {
        for command in [
            "byos_gdrive_start_auth",
            "byos_configure",
            "byos_disconnect",
        ] {
            let auth = DriveAuth::default();
            let old = auth
                .before_lock("byos_gdrive_start_auth", &V::Null)?
                .unwrap();
            auth.begin(old, "first", i64::MAX)?;
            let exchange = auth.exchange("first", i64::MAX, || Ok(true))?;
            let new = auth.before_lock(command, &V::Null)?.unwrap();
            assert_ne!(old, new);
            assert!(auth.begin(old, "first", i64::MAX).is_err());
            auth.begin(new, "second", i64::MAX)?;
            assert!(
                auth.commit(exchange, || panic!("stale exchange persisted"))
                    .is_err()
            );
            let current = auth.exchange("second", i64::MAX, || Ok(true))?;
            auth.commit(current, || Ok(()))?;
            assert!(auth.commit(current, || panic!("double commit")).is_err());
        }
        Ok(())
    }

    #[test]
    fn exchange_cannot_commit_after_the_deadline() -> Result<()> {
        let auth = DriveAuth::default();
        let exchange = auth.exchange("resumed", 1, || Ok(true))?;
        assert!(!auth.accepts_callback("resumed"));
        assert!(
            auth.commit(exchange, || panic!("expired exchange persisted"))
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn missing_original_is_distinct_from_failed_or_corrupt_download() -> Result<()> {
        assert!(original_available(Ok(b"book".to_vec()), "book")?);
        assert!(original_available(Ok(b"other".to_vec()), "book").is_err());
        assert!(!original_available(Err(CloudObjectMissing.into()), "book")?);
        for failure in ["vault_error", "cloud HTTP 401 Unauthorized", "timeout"] {
            assert!(original_available(Err(anyhow::anyhow!(failure)), "book").is_err());
        }
        Ok(())
    }

    #[test]
    fn drive_refresh_keeps_account_checkpoints_and_private_tokens_out_of_status() -> Result<()> {
        let mut config = json!({"provider":"gdrive","accountEmail":"a@example.test"});
        let destination = destination_id(&config)?;
        let mut token = json!({"accessToken":"first","refreshToken":"one","expiresIn":3600});
        update_token(&mut config, &token, 1)?;
        token["accessToken"] = json!("second");
        token["refreshToken"] = V::Null;
        update_token(&mut config, &token, 2)?;
        assert_eq!(config["refreshToken"], "one");
        assert_eq!(config["accessToken"], "second");
        assert_eq!(config["expiresAtMs"], 3_600_002);
        token["refreshToken"] = json!("two");
        update_token(&mut config, &token, 3)?;
        assert_eq!(config["refreshToken"], "two");
        assert_eq!(destination_id(&config)?, destination);
        config["accountEmail"] = json!("b@example.test");
        assert_ne!(destination_id(&config)?, destination);
        let status = connected("gdrive", "Google Drive", &config);
        assert!(status.get("accessToken").is_none() && status.get("refreshToken").is_none());
        Ok(())
    }

    #[test]
    fn drive_checkpoints_follow_both_account_and_root_folder() {
        let first = drive_checkpoint_key("account", "folder");
        assert_eq!(
            first,
            format!("{:x}", Sha256::digest(b"gdrive-v2|account|folder"))
        );
        assert_ne!(first, drive_checkpoint_key("other", "folder"));
        let replacement = drive_checkpoint_key("account", "replacement");
        assert_ne!(state_key(&first, "seq"), state_key(&replacement, "seq"));
        assert_ne!(
            stream_id("device", &first),
            stream_id("device", &replacement)
        );
    }

    #[test]
    fn checkpoint_namespace_follows_destination_without_persisting_credentials() -> Result<()> {
        let first = json!({
            "provider": "webdav",
            "endpointUrl": "https://user:password@example.test/vault",
            "username": "alice"
        });
        let same = json!({
            "provider": "webdav",
            "endpointUrl": "https://example.test/vault",
            "username": "alice"
        });
        let other = json!({
            "provider": "webdav",
            "endpointUrl": "https://example.test/other-vault",
            "username": "alice"
        });
        assert_eq!(destination_id(&first)?, destination_id(&same)?);
        assert_ne!(destination_id(&same)?, destination_id(&other)?);
        let namespace = destination_id(&same)?;
        assert!(!namespace.contains("password"));
        assert_ne!(
            state_key(&namespace, "seq"),
            state_key(&destination_id(&other)?, "seq")
        );
        assert_ne!(
            stream_id("device", &namespace),
            stream_id("device", &destination_id(&other)?)
        );
        assert_ne!(
            stream_id("device-a", &namespace),
            stream_id("device-b", &namespace)
        );
        Ok(())
    }

    #[test]
    fn switching_destination_starts_with_fresh_checkpoints() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        p.db.execute_batch(
            "CREATE TABLE client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT",
        )?;
        let old = "old-destination";
        let new = "new-destination";
        set(&p, &state_key(old, "seq"), &json!(9))?;
        set(&p, &state_key(old, "lastDigest"), &json!("old-head"))?;
        set(&p, &state_key(old, "initialized"), &json!(true))?;
        assert_eq!(get(&p, &state_key(new, "seq"), json!(0))?, json!(0));
        assert_eq!(get(&p, &state_key(new, "lastDigest"), V::Null)?, V::Null);
        assert_eq!(
            get(&p, &state_key(new, "initialized"), json!(false))?,
            json!(false)
        );
        Ok(())
    }
    #[derive(Default)]
    struct SyncCell<T>(std::sync::Mutex<T>);
    impl<T> SyncCell<T> {
        fn borrow(&self) -> std::sync::MutexGuard<'_, T> {
            self.0.lock().unwrap()
        }
        fn borrow_mut(&self) -> std::sync::MutexGuard<'_, T> {
            self.0.lock().unwrap()
        }
    }
    #[derive(Default)]
    struct TestCloud(
        SyncCell<std::collections::BTreeMap<String, Vec<u8>>>,
        SyncCell<Option<String>>,
    );
    impl Cloud for TestCloud {
        fn list(&self, _: &str) -> Result<Vec<String>> {
            Ok(self.0.borrow().keys().cloned().collect())
        }
        fn get(&self, key: &str) -> Result<Vec<u8>> {
            self.0
                .borrow()
                .get(key)
                .cloned()
                .context(CloudObjectMissing)
        }
        fn delete(&self, key: &str) -> Result<()> {
            ensure!(
                self.1.borrow().as_deref() != Some(key),
                "interrupted delete"
            );
            self.0.borrow_mut().remove(key);
            Ok(())
        }
        fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
            if (key.starts_with("vault/books/") || key.starts_with("vault/book-deletions/"))
                && self.0.borrow().get(key).is_some_and(|bytes| bytes == body)
            {
                return Ok(());
            }
            ensure!(
                self.0
                    .borrow_mut()
                    .insert(key.into(), body.to_vec())
                    .is_none()
            );
            Ok(())
        }
    }

    #[test]
    fn incomplete_repair_must_not_hide_a_gap() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(&root.path().join("writer"), "device")?;
        prepare(&p)?;
        let cloud = TestCloud::default();
        let stream = stream_id("writer", "dest");
        p.db.execute_batch(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<201)
             INSERT INTO marks(id,kind,note,updated_at) SELECT 'm'||i,'note','text',1 FROM n",
        )?;
        transfer_metadata(&p, &cloud, &stream, "dest")?;
        cloud.0.borrow_mut().retain(|k, _| !k.contains("/1-2-"));
        let (repair, _) = drive_generation(&p, &cloud, "dest", &stream)?;
        assert!(stage_next(&p, &repair, "dest", &mut 0)?);
        flush_pending(&p, &cloud, &repair, "dest", false)?;
        let peer = ps_db::Partition::open(&root.path().join("peer"), "device")?;
        prepare(&peer)?;
        let receive =
            || transfer_listed(&peer, &cloud, "peer", "dest", Some(journal_keys(&cloud)?));
        let err = receive().unwrap_err();
        assert_eq!(
            err.downcast_ref::<ps_sync_byos::JournalIssue>(),
            Some(&ps_sync_byos::JournalIssue::JournalGap)
        );
        transfer_listed(&p, &cloud, &repair, "dest", Some(journal_keys(&cloud)?))?;
        receive()?;
        assert_eq!(
            peer.db
                .query_row("SELECT count(*) FROM marks", [], |r| r.get::<_, usize>(0))?,
            201
        );
        // Lose the entire replacement while the original still has a hole.
        cloud
            .0
            .borrow_mut()
            .retain(|k, _| !k.starts_with(&format!("vault/journals/{repair}/")));
        let (next, listing) = drive_generation(&p, &cloud, "dest", &repair)?;
        transfer_listed(&p, &cloud, &next, "dest", Some(listing))?;
        let fresh = ps_db::Partition::open(&root.path().join("fresh"), "device")?;
        prepare(&fresh)?;
        transfer_listed(&fresh, &cloud, "fresh", "dest", Some(journal_keys(&cloud)?))?;
        assert_eq!(
            fresh
                .db
                .query_row("SELECT count(*) FROM marks", [], |r| r.get::<_, usize>(0))?,
            201
        );
        Ok(())
    }

    #[test]
    fn repair_sibling_cannot_mask_a_newer_gap() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(&root.path().join("a"), "device")?;
        prepare(&p)?;
        let cloud = TestCloud::default();
        let mut stream = stream_id("local", "dest");
        for seq in 1..=5 {
            p.db.execute(
                "INSERT INTO marks(id,kind,note,updated_at) VALUES(?,'note','test',1)",
                [format!("m{seq}")],
            )?;
            transfer_metadata(&p, &cloud, &stream, "dest")?;
            if seq <= 2 {
                let prefix = format!("vault/journals/{stream}/1-{seq}-");
                cloud
                    .0
                    .borrow_mut()
                    .retain(|key, _| !key.starts_with(&prefix));
                let (repair, listing) = drive_generation(&p, &cloud, "dest", &stream)?;
                assert_ne!(repair, stream);
                // Reproduce the old flattened R1/R2 naming as well. R1's
                // first segment cannot vouch for any part of R2.
                stream = if seq == 2 {
                    format!(
                        "{}_r{}",
                        stream_id("local", "dest"),
                        Uuid::new_v4().simple()
                    )
                } else {
                    repair
                };
                transfer_listed(&p, &cloud, &stream, "dest", Some(listing))?;
            }
        }
        let prefix = format!("vault/journals/{stream}/1-2-");
        cloud
            .0
            .borrow_mut()
            .retain(|key, _| !key.starts_with(&prefix));
        let peer = ps_db::Partition::open(&root.path().join("peer"), "device")?;
        prepare(&peer)?;
        let err = transfer_listed(&peer, &cloud, "peer", "dest", Some(journal_keys(&cloud)?))
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<ps_sync_byos::JournalIssue>(),
            Some(&ps_sync_byos::JournalIssue::JournalGap)
        );
        let (next, listing) = drive_generation(&p, &cloud, "dest", &stream)?;
        transfer_listed(&p, &cloud, &next, "dest", Some(listing))?;
        transfer_listed(&peer, &cloud, "peer", "dest", Some(journal_keys(&cloud)?))?;
        assert_eq!(
            peer.db
                .query_row("SELECT count(*) FROM marks", [], |r| r.get::<_, usize>(0))?,
            5
        );
        Ok(())
    }

    #[test]
    fn same_folder_wipe_head_or_middle_loss_rotates_once_and_replays_from_one() -> Result<()> {
        for lost in [None, Some(1), Some(2), Some(3)] {
            let root = tempfile::tempdir()?;
            let p = ps_db::Partition::open(root.path(), "device")?;
            prepare(&p)?;
            let cloud = TestCloud::default();
            let destination = drive_checkpoint_key("same", "folder");
            let stream = stream_id("local", &destination);
            for seq in 1..=3 {
                p.db.execute(
                    "INSERT INTO marks(id,kind,note,updated_at) VALUES(?,'note','first',1)",
                    [format!("m{seq}")],
                )?;
                transfer_metadata(&p, &cloud, &stream, &destination)?;
            }
            assert_eq!(cloud.0.borrow().len(), 3);
            assert_eq!(
                drive_generation(&p, &cloud, &destination, &stream)?.0,
                stream
            );
            cloud
                .0
                .borrow_mut()
                .retain(|key, _| lost.is_some_and(|seq| !key.contains(&format!("/1-{seq}-"))));
            let (repair, listing) = drive_generation(&p, &cloud, &destination, &stream)?;
            assert_ne!(repair, stream);
            assert_eq!(get(&p, &state_key(&destination, "seq"), V::Null)?, 0);
            assert_eq!(Journal::open(&p.db)?.outgoing(&destination)?.len(), 3);
            transfer_listed(&p, &cloud, &repair, &destination, Some(listing))?;
            assert!(
                cloud
                    .0
                    .borrow()
                    .keys()
                    .any(|key| key.starts_with(&format!("vault/journals/{repair}/1-1-")))
            );
            assert_eq!(
                drive_generation(&p, &cloud, &destination, &repair)?.0,
                repair
            );
            assert!(Journal::open(&p.db)?.outgoing(&destination)?.is_empty());
            let peer_dir = tempfile::tempdir()?;
            let peer = ps_db::Partition::open(peer_dir.path(), "device")?;
            prepare(&peer)?;
            transfer_listed(
                &peer,
                &cloud,
                "peer",
                &destination,
                Some(journal_keys(&cloud)?),
            )?;
            assert_eq!(
                peer.db
                    .query_row("SELECT count(*) FROM marks", [], |r| r.get::<_, usize>(0))?,
                3
            );
        }
        Ok(())
    }

    #[test]
    fn listing_or_probe_failure_preserves_generation_and_reservation() -> Result<()> {
        struct Failed(&'static str, bool);
        impl Cloud for Failed {
            fn list(&self, _: &str) -> Result<Vec<String>> {
                if self.1 {
                    Ok(Vec::new())
                } else {
                    anyhow::bail!("{}", self.0)
                }
            }
            fn get(&self, _: &str) -> Result<Vec<u8>> {
                anyhow::bail!("{}", self.0)
            }
            fn put_new(&self, _: &str, _: &[u8]) -> Result<()> {
                panic!("blind upload")
            }
        }
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let cloud = TestCloud::default();
        p.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','first',1)",
            [],
        )?;
        transfer_metadata(&p, &cloud, "stream", "dest")?;
        p.db.execute("UPDATE marks SET note='second',updated_at=2", [])?;
        Journal::open(&p.db)?.capture_local()?;
        assert!(stage_next(&p, "stream", "dest", &mut 0)?);
        for reason in [
            "429",
            "403",
            "timeout",
            "incomplete Drive search",
            "cloud HTTP 404 Not Found",
        ] {
            for probe in [false, true] {
                let failed = Failed(reason, probe);
                assert!(drive_generation(&p, &failed, "dest", "stream").is_err());
                assert!(flush_pending(&p, &failed, "stream", "dest", true).is_err());
                assert_eq!(get(&p, &state_key("dest", "seq"), V::Null)?, 1);
                assert_eq!(
                    p.db.query_row("SELECT count(*) FROM byos_pending", [], |r| r
                        .get::<_, usize>(0))?,
                    1
                );
            }
        }
        flush_pending(&p, &cloud, "stream", "dest", true)?;
        assert_eq!(cloud.0.borrow().len(), 2);
        Ok(())
    }

    #[test]
    fn replaced_drive_root_gets_its_own_first_segment() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = ps_db::Partition::open(dir.path(), "device")?;
        prepare(&p)?;
        p.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','first',1)",
            [],
        )?;
        let journal = Journal::open(&p.db)?;
        let account = destination_id(&json!({"provider":"gdrive","accountId":"same-account"}))?;
        let original = drive_checkpoint_key(&account, "original");
        let replacement = drive_checkpoint_key(&account, "replacement");
        // Lose the original folder after reserving bytes but before receiving an ACK.
        pending_schema(&p)?;
        journal.capture_local()?;
        let old_stream = stream_id("device", &original);
        assert!(stage_next(&p, &old_stream, &original, &mut 0)?);

        let transfer = |key: &str| -> Result<()> {
            let cloud = TestCloud::default();
            let stream = stream_id("device", key);
            transfer_metadata(&p, &cloud, &stream, key)?;
            assert_eq!(cloud.0.borrow().len(), 1);
            assert_eq!(get(&p, &state_key(key, "seq"), V::Null)?, 1);
            assert!(journal.outgoing(key)?.is_empty());
            Ok(())
        };
        transfer(&replacement)?;
        let reserved: String = p.db.query_row(
            "SELECT stream FROM byos_pending WHERE destination=?",
            [&original],
            |r| r.get(0),
        )?;
        assert_eq!(reserved, old_stream);
        assert!(!journal.outgoing(&original)?.is_empty());
        transfer(&original)?;
        assert!(get(&p, &state_key(&account, "seq"), V::Null)?.is_null());
        Ok(())
    }

    #[test]
    fn retry_finishes_reserved_bytes_before_new_edits() -> Result<()> {
        let root = tempfile::tempdir()?;
        let cloud = TestCloud::default();
        {
            let p = ps_db::Partition::open(root.path(), "device")?;
            p.db.execute_batch(
                "CREATE TABLE client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
            INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','first',1)",
            )?;
            pending_schema(&p)?;
            Journal::open(&p.db)?.capture_local()?;
            assert!(stage_next(&p, "stream", "dest", &mut 0)?);
            let segment =
                p.db.query_row("SELECT path,bytes FROM byos_pending", [], |r| {
                    Ok(Segment {
                        path: r.get(0)?,
                        bytes: r.get(1)?,
                    })
                })?;
            segment.upload(&cloud)?;
            // Lose the process after PUT and before replay/checkpoint.
        }
        let p = ps_db::Partition::open(root.path(), "device")?;
        p.db.execute("UPDATE marks SET note='second'", [])?;
        flush_pending(&p, &cloud, "stream", "dest", true)?;
        assert_eq!(get(&p, &state_key("dest", "seq"), V::Null)?, 1);
        Journal::open(&p.db)?.capture_local()?;
        assert!(stage_next(&p, "stream", "dest", &mut 0)?);
        flush_pending(&p, &cloud, "stream", "dest", false)?;
        assert!(!stage_next(&p, "stream", "dest", &mut 0)?);
        let files = cloud.0.borrow();
        assert_eq!(files.len(), 2);
        for (i, (path, body)) in files.iter().enumerate() {
            assert!(path.starts_with(&format!("vault/journals/stream/1-{}-", i + 1)));
            assert_eq!(
                serde_json::from_slice::<V>(body)?["row"]["note"],
                ["first", "second"][i]
            );
        }
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM journal_heads", [], |r| r
                .get::<_, usize>(0))?,
            2
        );
        Ok(())
    }

    #[test]
    fn policy_defaults_and_connected_edits_preserve_explicit_opt_out() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let vault = ps_keystore::MemoryStore::default();
        let status = connected("webdav", "host", &json!({}));
        let mut options = sync_options(&json!({"autoSyncMode":"smart"}));
        apply_auth_choices(&mut options, &json!({"autoSyncOnLaunch":false}));
        assert_eq!(
            connected("onedrive", "test", &options)["syncPolicy"]["autoSyncMode"],
            "off"
        );
        apply_auth_choices(&mut options, &json!({"autoSyncOnLaunch":true}));
        assert_eq!(options["autoSyncMode"], "smart");
        let disabled = connected(
            "webdav",
            "host",
            &json!({"autoSyncMode":"off","syncBookFiles":false}),
        );
        let unchanged = configure_options(&disabled, &json!({}))?;
        assert_eq!(unchanged["autoSyncMode"], "off");
        assert_eq!(unchanged["syncBookFiles"], false);
        let launch = connected("s3", "host", &json!({"autoSyncMode":"launch"}));
        assert_eq!(
            configure_options(&launch, &json!({"autoSyncOnLaunch":true}))?["autoSyncMode"],
            "launch"
        );
        assert_eq!(
            configure_options(
                &disabled,
                &json!({"autoSyncOnLaunch":false,"autoSyncMode":"smart"})
            )?["autoSyncOnLaunch"],
            true
        );
        assert!(configure_options(&disabled, &json!({"autoSyncMode":"unknown"})).is_err());
        assert_eq!(empty()["syncBookFiles"], true);
        assert_eq!(sync_options(&json!({}))["syncBookFiles"], true);
        assert_eq!(
            status["syncPolicy"],
            json!({
                "syncReadingData":true,"syncNotes":true,"syncPreferences":true,
                "syncBookFiles":true,"excludedBookIds":[],"autoSyncMode":"smart",
                "syncConcurrency":3,
                "extensions":{
                    "syncTranslationProfiles":true,"syncTranslationBookSettings":true,
                    "syncDictionaryCatalog":true,"syncDictionaryFiles":false,
                    "syncFontPreferences":true,"syncFontFiles":false,
                    "syncReadingHabits":true,"encryptedTranslationKeys":false
                }
            })
        );
        set(&p, "byos", &json!({"syncBookFiles":false}))?;
        assert_eq!(
            load_status(&p, &vault)?["syncPolicy"]["syncBookFiles"],
            false
        );
        let updated = update_policy(
            &p,
            status,
            &json!({"syncNotes":false,"autoSyncOnLaunch":false,"excludedBookIds":["one"]}),
        )?;
        assert_eq!(updated["connected"], true);
        assert_eq!(updated["syncBookFiles"], false);
        assert_eq!(updated["autoSyncOnLaunch"], false);
        assert_eq!(load_status(&p, &vault)?, updated);
        assert!(update_policy(&p, updated.clone(), &json!({"syncBookFiles":"false"})).is_err());
        let updated = update_policy(&p, updated, &json!({"syncBookFiles":true}))?;
        assert_eq!(updated["syncPolicy"]["syncNotes"], false);
        assert_eq!(updated["syncBookFiles"], true);
        assert_eq!(get(&p, POLICY_KEY, V::Null)?, updated["syncPolicy"]);
        Ok(())
    }

    #[test]
    fn global_typography_round_trips_only_when_preferences_are_enabled() -> Result<()> {
        let root = tempfile::tempdir()?;
        let a = ps_db::Partition::open(&root.path().join("a"), "device")?;
        let b = ps_db::Partition::open(&root.path().join("b"), "device")?;
        prepare(&a)?;
        prepare(&b)?;
        let cloud = TestCloud::default();
        transfer_metadata(&a, &cloud, "a", "dest")?;
        let mut prefs = ps_sync_byos::typography_defaults();
        prefs["fontSizePx"] = json!(22);
        prefs["fontKey"] = json!("wenkai");
        prefs["marginPreset"] = json!("wide");
        prefs["lineHeight"] = json!(2.1);
        prefs["dayPaper"] = json!("sepia");
        prefs["nightPaper"] = json!("obsidian");
        prefs["writingDirection"] = json!("vertical-rl");
        prefs["pageTurnMode"] = json!("scroll");
        let mut local = prefs.clone();
        local["sourcePath"] = json!("secret-path");
        set(&a, "typography", &local)?;
        let v2 = json!({"version":2,"layout":{"columns":"auto","margins":{"left":0,"right":160,"top":120,"bottom":0},"maxLineWidth":"unlimited","columnGap":118,"writingDirection":"publisher"},"font":{"weight":450,"size":47.5,"publisherMode":"body","family":"a".repeat(32)},"paragraph":{"lineHeight":2.35,"paragraphAfter":2.95,"paragraphBefore":1.55,"firstLineIndent":3.75,"letterSpacing":-0.04,"wordSpacing":0.55,"textAlign":"center"},"navigation":{"turnMode":"slide","motionSpeed":"slow"}});
        a.db.execute("INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('global','reader','typography.v2',?)",[v2.to_string()])?;
        set(&a, "lock", &json!({"pin":"secret-pin"}))?;
        update_policy(&a, empty(), &json!({"syncPreferences":false}))?;
        transfer_metadata(&a, &cloud, "a", "dest")?;
        assert!(Journal::open(&a.db)?.versions()?.is_empty());
        update_policy(
            &a,
            empty(),
            &json!({"syncPreferences":true,"syncReadingData":false}),
        )?;
        transfer_metadata(&a, &cloud, "a", "dest")?;
        update_policy(&b, empty(), &json!({"syncPreferences":false}))?;
        transfer_metadata(&b, &cloud, "b", "dest")?;
        assert!(get(&b, "typography", V::Null)?.is_null());
        update_policy(&b, empty(), &json!({"syncPreferences":true}))?;
        transfer_metadata(&b, &cloud, "b", "dest")?;
        let mut received = prefs.clone();
        received["fontSizePx"] = json!(18);
        received["pageTurnMode"] = json!("slide");
        received["marginPreset"] = json!("standard");
        assert_eq!(get(&b, "typography", V::Null)?, received);
        let raw: String = b.db.query_row(
            "SELECT value_json FROM preferences WHERE key='typography.v2'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<V>(&raw)?,
            json!({
                "version":2,"font":{"weight":450,"publisherMode":"smart"},
                "layout":{"writingDirection":"publisher"},"paragraph":v2["paragraph"]
            })
        );
        prefs["fontKey"] = json!("secret-local-font/path");
        prefs["fontSizePx"] = json!(20);
        set(&b, "typography", &prefs)?;
        transfer_metadata(&b, &cloud, "b", "dest")?;
        transfer_metadata(&a, &cloud, "a", "dest")?;
        prefs["fontKey"] = json!("default");
        prefs["fontSizePx"] = json!(22);
        assert_eq!(get(&a, "typography", V::Null)?, prefs);
        assert!(
            !cloud
                .0
                .borrow()
                .values()
                .any(|bytes| String::from_utf8_lossy(bytes).contains("secret-"))
        );
        Ok(())
    }

    #[test]
    fn excluded_categories_survive_initial_capture_replay_and_retry() -> Result<()> {
        let root = tempfile::tempdir()?;
        let a = ps_db::Partition::open(&root.path().join("a"), "device")?;
        let b = ps_db::Partition::open(&root.path().join("b"), "device")?;
        prepare(&a)?;
        prepare(&b)?;
        let cloud = TestCloud::default();
        a.db.execute_batch("INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','private',1);
            INSERT INTO shelves(id,name,sort_order,created_at) VALUES('s','group',1,1);
            INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('global','reader','size','16');")?;
        let status = update_policy(
            &a,
            empty(),
            &json!({"syncNotes":false,"syncPreferences":false}),
        )?;
        transfer_metadata(&a, &cloud, "a", "dest")?;
        assert_eq!(Journal::open(&a.db)?.versions()?.len(), 1);
        let peer = update_policy(&b, empty(), &json!({"syncReadingData":false}))?;
        transfer_metadata(&b, &cloud, "b", "dest")?;
        assert!(b.groups()?.is_empty());
        update_policy(&b, peer, &json!({"syncReadingData":true}))?;
        transfer_metadata(&b, &cloud, "b", "dest")?;
        assert_eq!(b.groups()?.len(), 1);
        let status = update_policy(
            &a,
            status,
            &json!({"syncNotes":true,"syncPreferences":true}),
        )?;
        Journal::open(&a.db)?.capture_local()?;
        assert!(stage_next(&a, "a", "dest", &mut 0)?);
        let status = update_policy(&a, status, &json!({"syncNotes":false}))?;
        transfer_metadata(&a, &cloud, "a", "dest")?;
        assert!(
            !cloud
                .0
                .borrow()
                .values()
                .any(|bytes| String::from_utf8_lossy(bytes).contains("private"))
        );
        transfer_metadata(&b, &cloud, "b", "dest")?;
        assert_eq!(
            b.db.query_row("SELECT count(*) FROM preferences", [], |r| r
                .get::<_, usize>(0))?,
            1
        );
        update_policy(&a, status, &json!({"syncNotes":true}))?;
        transfer_metadata(&a, &cloud, "a", "dest")?;
        transfer_metadata(&b, &cloud, "b", "dest")?;
        assert_eq!(
            b.db.query_row("SELECT note FROM marks", [], |r| r.get::<_, String>(0))?,
            "private"
        );
        Ok(())
    }

    fn original_fixture(
        path: &std::path::Path,
        source: &std::path::Path,
        device: &str,
    ) -> Result<(ps_db::Partition, String, V)> {
        let mut p = ps_db::Partition::open(path, "device")?;
        prepare(&p)?;
        let id = ps_importer::import(&mut p, source, ps_importer::Mode::Copy)?;
        let status = connected("webdav", "host", &json!({}));
        set(&p, "byos", &status)?;
        set(&p, "device", &json!(device))?;
        set(&p, ORIGINALS_DESTINATION, &json!("dest"))?;
        Ok((p, id, status))
    }

    #[test]
    fn shelf_removal_follows_reading_data_with_typography_off() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"original")?;
        let (a, id, _) = original_fixture(&root.path().join("a"), &source, "a")?;
        let b = ps_db::Partition::open(&root.path().join("b"), "device")?;
        prepare(&b)?;
        for p in [&a, &b] {
            update_policy(p, empty(), &json!({"syncPreferences":false}))?;
        }
        let cloud = TestCloud::default();
        let sync = || -> Result<()> {
            transfer_metadata(&a, &cloud, "a", "dest")?;
            transfer_metadata(&b, &cloud, "b", "dest")
        };
        sync()?;
        a.db.execute("INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book',?,'shelf.removed','true'),('global','reader','size','16')", [&id])?;
        sync()?;
        let count = || {
            b.db.query_row(
                "SELECT count(*) FROM preferences WHERE key='shelf.removed' AND target_id=?",
                [&id],
                |r| r.get::<_, usize>(0),
            )
        };
        assert_eq!(count()?, 1);
        a.db.execute("DELETE FROM preferences WHERE key='shelf.removed'", [])?;
        sync()?;
        assert_eq!(count()?, 0);
        assert!(
            !cloud
                .0
                .borrow()
                .values()
                .any(|bytes| String::from_utf8_lossy(bytes).contains("\"size\""))
        );
        Ok(())
    }

    #[test]
    fn cancelled_batch_does_not_resume_untouched_books_after_restart() -> Result<()> {
        struct Stop(TestCloud, SyncControl, bool);
        impl Cloud for Stop {
            fn list(&self, key: &str) -> Result<Vec<String>> {
                self.0.list(key)
            }
            fn get(&self, key: &str) -> Result<Vec<u8>> {
                self.0.get(key)
            }
            fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
                self.0.put_new(key, body)?;
                if self.2 && key.ends_with(".pending") {
                    self.1
                        .cancel
                        .store(true, std::sync::atomic::Ordering::Release);
                }
                Ok(())
            }
            fn delete(&self, key: &str) -> Result<()> {
                self.0.delete(key)?;
                if key.ends_with(".pending") {
                    self.1
                        .cancel
                        .store(true, std::sync::atomic::Ordering::Release);
                }
                Ok(())
            }
        }
        for during_reservation in [false, true] {
            let root = tempfile::tempdir()?;
            let source = root.path().join("book.txt");
            std::fs::write(&source, b"original")?;
            let dir = root.path().join("a");
            let (mut p, first, status) = original_fixture(&dir, &source, "a")?;
            std::fs::write(&source, b"another")?;
            let second = ps_importer::import(&mut p, &source, ps_importer::Mode::Copy)?;
            let status = update_policy(&p, status, &json!({"syncConcurrency":1}))?;
            let cloud = Stop(
                TestCloud::default(),
                SyncControl::default(),
                during_reservation,
            );
            sync_originals(&mut p, |_| unreachable!(), &cloud, "a", "dest")?;
            let result = ps_sync_byos::with_active_control(&cloud.1, || {
                delete_books(&p, &cloud, "dest", &status, &[first, second])
            })?;
            let rows = result["results"].as_array().unwrap();
            assert_eq!(
                rows.iter().any(|r| r["state"] == "confirmed"),
                !during_reservation
            );
            let skipped = rows
                .iter()
                .find(|r| r["state"] == "skipped")
                .context("missing skipped")?["bookId"]
                .as_str()
                .unwrap();
            drop(p);
            let mut p = ps_db::Partition::open(&dir, "device")?;
            prepare(&p)?;
            sync_originals(&mut p, |_| unreachable!(), &cloud.0, "a", "dest")?;
            assert!(
                cloud
                    .get(&format!("vault/books/{skipped}/complete"))
                    .is_ok()
            );
            assert!(!deletions::load(&p, "dest")?.contains_key(skipped));
            assert!(!cloud.list("")?.iter().any(|k| k.ends_with(".pending")));
            if during_reservation {
                assert_eq!(
                    cloud
                        .list("")?
                        .iter()
                        .filter(|k| k.ends_with("/complete"))
                        .count(),
                    2
                );
            }
        }
        Ok(())
    }

    #[test]
    fn missing_original_directory_is_repaired_without_resetting_the_vault() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"original")?;
        let (mut p, id, _) = original_fixture(&root.path().join("a"), &source, "a")?;
        let cloud = TestCloud::default();
        let sync = |p: &mut ps_db::Partition| {
            sync_originals_controlled(
                p,
                |_| unreachable!(),
                &cloud,
                "a",
                "dest",
                OriginalSelection::All(&V::Null),
                &SyncControl::default(),
            )
        };
        assert_eq!(sync(&mut p)?.uploaded_books, 1);
        assert_eq!(sync(&mut p)?.uploaded_books, 0);
        let prefix = format!("vault/books/{id}/");
        cloud
            .0
            .borrow_mut()
            .retain(|key, _| !key.starts_with(&prefix));
        assert_eq!(sync(&mut p)?.uploaded_books, 1);
        assert_eq!(cloud.get(&format!("{prefix}0"))?, b"original");
        assert_eq!(sync(&mut p)?.uploaded_books, 0);
        // WebDAV Depth:1 and native drives can retain an empty book folder.
        cloud
            .0
            .borrow_mut()
            .retain(|key, _| !key.starts_with(&prefix));
        cloud.0.borrow_mut().insert(prefix.clone(), Vec::new());
        assert_eq!(sync(&mut p)?.uploaded_books, 1);
        assert_eq!(sync(&mut p)?.uploaded_books, 0);
        transfer_metadata(&p, &cloud, "a", "dest")?;
        let mut fresh = ps_db::Partition::open(&root.path().join("fresh"), "device")?;
        prepare(&fresh)?;
        transfer_metadata(&fresh, &cloud, "fresh", "dest")?;
        assert_eq!(sync(&mut fresh)?.downloaded_books, 1);
        Ok(())
    }

    #[test]
    fn depth_one_inventory_rotates_without_reading_chunks() -> Result<()> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        #[derive(Default)]
        struct DepthOne(TestCloud, AtomicUsize);
        impl Cloud for DepthOne {
            fn list(&self, prefix: &str) -> Result<Vec<String>> {
                let mut keys = self.0.list(prefix)?;
                if prefix == "vault/books/" {
                    keys.retain(|key| key.ends_with('/'));
                }
                Ok(keys)
            }
            fn get(&self, key: &str) -> Result<Vec<u8>> {
                if key.starts_with("vault/books/") {
                    ensure!(key.ends_with("/complete"), "unexpected chunk probe");
                    self.1.fetch_add(1, Ordering::Relaxed);
                }
                self.0.get(key)
            }
            fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
                self.0.put_new(key, body)
            }
        }
        let root = tempfile::tempdir()?;
        let dir = root.path().join("device");
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"first")?;
        let (mut p, _, _) = original_fixture(&dir, &source, "a")?;
        for i in 1..10 {
            std::fs::write(&source, format!("book {i}"))?;
            ps_importer::import(&mut p, &source, ps_importer::Mode::Copy)?;
        }
        let cloud = DepthOne::default();
        for book in originals(&p)? {
            let (hash, _) = book_identity(&book.identity).unwrap();
            set(&p, &format!("uploaded:dest:a:{hash}"), &json!(true))?;
            cloud
                .0
                .0
                .borrow_mut()
                .insert(format!("vault/books/{hash}/"), vec![]);
            cloud.put_new(
                &format!("vault/books/{hash}/complete"),
                book.identity.as_bytes(),
            )?;
        }
        let run = |p: &mut ps_db::Partition| {
            sync_originals_controlled(
                p,
                |_| unreachable!(),
                &cloud,
                "a",
                "dest",
                OriginalSelection::All(&V::Null),
                &SyncControl::default(),
            )
        };
        assert_eq!(run(&mut p)?.uploaded_books, 0);
        assert_eq!(cloud.1.swap(0, Ordering::Relaxed), 8);
        drop(p);
        let mut reopened = ps_db::Partition::open(&dir, "device")?;
        assert_eq!(run(&mut reopened)?.uploaded_books, 0);
        assert_eq!(cloud.1.load(Ordering::Relaxed), 2);
        Ok(())
    }

    #[test]
    fn switching_network_stops_chunks_and_allows_resume() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("large.txt");
        std::fs::write(&source, vec![b'a'; (2 << 20) + 1])?;
        let hash = format!("{:x}", Sha256::digest(std::fs::read(&source)?));
        let info = management::BookTransferInfo {
            book_id: "a",
            title: "book",
            hash: &hash,
            size: (2 << 20) + 1,
            concurrency: 1,
        };
        let cloud = TestCloud::default();
        let first = format!("vault/books/{hash}/0");
        let limited = TransferCloud(&cloud, || !cloud.0.borrow().contains_key(&first));
        let control = SyncControl::default();
        let err =
            management::upload_original_resumable(&limited, &source, &info, &control).unwrap_err();
        assert!(err.is::<TransferDeferred>());
        assert!(cloud.0.borrow().contains_key(&first));
        assert!(
            !cloud
                .0
                .borrow()
                .contains_key(&format!("vault/books/{hash}/1"))
        );
        assert!(limited.get(&first).unwrap_err().is::<TransferDeferred>());
        management::upload_original_resumable(&cloud, &source, &info, &control)?;
        assert!(
            cloud
                .0
                .borrow()
                .contains_key(&format!("vault/books/{hash}/1"))
        );
        Ok(())
    }

    #[test]
    fn automatic_download_defers_on_metered_network_without_marking_remote_missing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"original")?;
        let (mut p, id, status) = original_fixture(&root.path().join("peer"), &source, "b")?;
        p.db.execute(
            "UPDATE local_books SET availability='missing' WHERE id=?",
            [&id],
        )?;
        let cloud = TestCloud::default();
        let args = json!({"trigger":"auto_debounced","networkType":"cellular"});
        let report = sync_originals_controlled(
            &mut p,
            |_| unreachable!(),
            &cloud,
            "b",
            "dest",
            OriginalSelection::All(&args),
            &SyncControl::default(),
        )?;
        assert!(report.omissions.books.is_empty());
        assert_eq!(
            content_inventory(&p, &status)?["books"][0]["state"],
            "pending_download"
        );
        let manual = sync_originals(&mut p, |_| unreachable!(), &cloud, "b", "dest")?;
        assert_eq!(manual.books[0]["reason"], "remote_missing");
        Ok(())
    }

    #[test]
    fn unrelated_policy_updates_cannot_authorize_restoration() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"private")?;
        let (p, id, status) = original_fixture(&root.path().join("peer"), &source, "b")?;
        let cloud = TestCloud::default();
        deletions::begin(&p, &cloud, "dest", &originals(&p)?[0].identity)?;
        // No inventory has been loaded yet.
        update_policy(&p, status.clone(), &json!({"excludedBookIds":[]}))?;
        assert_eq!(
            content_inventory(&p, &status)?["policy"]["excludedBookIds"],
            json!([id])
        );
        for patch in [
            json!({"syncNotes":false}),
            json!({"syncPreferences":false,"excludedBookIds":[]}),
        ] {
            update_policy(&p, status.clone(), &patch)?;
            assert!(matches!(
                deletions::load(&p, "dest")?.get(&id),
                Some(Deletion::Deleted(_))
            ));
        }
        // A fresh deletion invalidates an older displayed list.
        deletions::begin(&p, &cloud, "dest", &originals(&p)?[0].identity)?;
        update_policy(&p, status.clone(), &json!({"excludedBookIds":[]}))?;
        assert!(matches!(
            deletions::load(&p, "dest")?.get(&id),
            Some(Deletion::Deleted(_))
        ));
        update_policy(&p, status, &json!({"restoreBookId":id}))?;
        assert!(matches!(
            deletions::load(&p, "dest")?.get(&id),
            Some(Deletion::Restoring(_))
        ));
        Ok(())
    }

    #[test]
    fn explicit_retry_takes_over_abandoned_peer_deletion() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"original")?;
        let (mut a, id, status) = original_fixture(&root.path().join("a"), &source, "a")?;
        let (mut b, _, _) = original_fixture(&root.path().join("b"), &source, "b")?;
        let cloud = TestCloud::default();
        sync_originals(&mut a, |_| unreachable!(), &cloud, "a", "dest")?;
        *cloud.1.borrow_mut() = Some(format!("vault/books/{id}/0"));
        delete_cloud_book(&a, &cloud, "dest", status.clone(), &id)?;
        drop(a);
        cloud.1.borrow_mut().take();
        let other = format!(
            "vault/book-deletions/{}.{}.pending",
            "0".repeat(64),
            "1".repeat(32)
        );
        cloud.put_new(&other, b"pending")?;
        sync_originals(&mut b, |_| unreachable!(), &cloud, "b", "dest")?;
        assert!(matches!(
            deletions::load(&b, "dest")?.get(&id),
            Some(Deletion::PeerPending)
        ));
        delete_cloud_book(&b, &cloud, "dest", status.clone(), &id)?;
        sync_originals(&mut b, |_| unreachable!(), &cloud, "b", "dest")?;
        let state = ps_sync_byos::originals::book_deletions(&cloud)?;
        assert!(state[&id].pending.is_empty());
        assert!(!state[&id].markers.is_empty());
        assert!(cloud.get(&other).is_ok());
        assert!(
            !cloud
                .list("")?
                .iter()
                .any(|k| k.starts_with(&format!("vault/books/{id}/")))
        );
        assert_eq!(
            content_inventory(&b, &status)?["books"][0]["state"],
            "excluded"
        );
        update_policy(&b, status, &json!({"restoreBookId":id}))?;
        sync_originals(&mut b, |_| unreachable!(), &cloud, "b", "dest")?;
        let mut returned = ps_db::Partition::open(&root.path().join("a"), "device")?;
        sync_originals(&mut returned, |_| unreachable!(), &cloud, "a", "dest")?;
        assert_eq!(cloud.get(&format!("vault/books/{id}/0"))?, b"original");
        Ok(())
    }

    #[test]
    fn stale_cleanup_preserves_a_newer_authorized_restoration() -> Result<()> {
        use ps_sync_byos::originals::{
            begin_restore, discard_stale, finish_delete, reserve_delete, restore_original,
        };
        let cloud = TestCloud::default();
        let hash = "a".repeat(64);
        let claim = "2".repeat(32);
        reserve_delete(&cloud, &hash, &"1".repeat(32))?;
        let tokens = finish_delete(&cloud, &hash, 8, &"1".repeat(32))?;
        begin_restore(&cloud, &hash, &tokens)?;
        let prefix = format!("vault/books/{hash}/");
        cloud.put_new(&format!("{prefix}0"), b"original")?;
        discard_stale(&cloud, &hash, 8, &[], &claim)?;
        assert_eq!(cloud.get(&format!("{prefix}0"))?, b"original");
        cloud.put_new(&format!("{prefix}complete"), b"complete")?;
        restore_original(&cloud, &hash, &tokens)?;
        discard_stale(&cloud, &hash, 8, &[], &claim)?;
        assert_eq!(cloud.get(&format!("{prefix}0"))?, b"original");
        assert_eq!(cloud.get(&format!("{prefix}complete"))?, b"complete");
        Ok(())
    }

    #[test]
    fn stale_upload_is_swept_on_both_sides_of_complete() -> Result<()> {
        struct Race {
            cloud: TestCloud,
            trigger: &'static str,
            marker: String,
        }
        impl Cloud for Race {
            fn list(&self, prefix: &str) -> Result<Vec<String>> {
                self.cloud.list(prefix)
            }
            fn get(&self, key: &str) -> Result<Vec<u8>> {
                self.cloud.get(key)
            }
            fn delete(&self, key: &str) -> Result<()> {
                self.cloud.delete(key)
            }
            fn put_new(&self, key: &str, bytes: &[u8]) -> Result<()> {
                if key.ends_with(self.trigger) {
                    self.cloud.put_new(&self.marker, b"deleted")?;
                }
                if self.trigger == "/0" && key.ends_with("/complete") {
                    panic!("published after observing a deletion");
                }
                self.cloud.put_new(key, bytes)
            }
        }
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"original")?;
        for (index, (trigger, suffix)) in [("/0", ""), ("/complete", ""), ("/0", ".pending")]
            .into_iter()
            .enumerate()
        {
            let (mut p, id, _) =
                original_fixture(&root.path().join(index.to_string()), &source, "b")?;
            let race = Race {
                cloud: TestCloud::default(),
                trigger,
                marker: format!("vault/book-deletions/{id}.{}{suffix}", "1".repeat(32)),
            };
            sync_originals(&mut p, |_| unreachable!(), &race, "b", "dest")?;
            assert!(race.get(&race.marker).is_ok());
            assert!(
                !race
                    .list("")?
                    .iter()
                    .any(|k| k.starts_with(&format!("vault/books/{id}/")))
            );
            assert!(get(&p, &format!("uploaded:dest:b:{id}"), V::Null)?.is_null());
            assert!(deletions::load(&p, "dest")?.contains_key(&id));
        }
        Ok(())
    }

    #[test]
    fn cloud_cleanup_survives_restart_and_retries_before_upload() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("source.txt");
        std::fs::write(&source, vec![b'a'; (2 << 20) + 10])?;
        for (fail_at, manual) in [("complete", true), ("1", false)] {
            let path = root.path().join(fail_at);
            let (mut p, id, status) = original_fixture(&path, &source, "a")?;
            let cloud = TestCloud::default();
            sync_originals(&mut p, |_| unreachable!(), &cloud, "a", "dest")?;
            let prefix = format!("vault/books/{id}/");
            let uploaded = format!("uploaded:dest:a:{id}");
            *cloud.1.borrow_mut() = Some(format!("{prefix}{fail_at}"));
            let result = delete_cloud_book(&p, &cloud, "dest", status.clone(), &id)?;
            assert_eq!(result["books"][0]["state"], "error");
            assert_eq!(result["books"][0]["reason"], "cleanup_failed");
            assert_eq!(result["books"][0]["cloudAvailable"], true);
            assert_eq!(result["books"][0]["remoteStored"], true);
            assert_eq!(get(&p, &uploaded, V::Null)?, true);
            assert!(cloud.get(&format!("{prefix}{fail_at}")).is_ok());
            if !manual {
                assert!(cloud.get(&format!("{prefix}0")).is_err());
                assert!(cloud.get(&format!("{prefix}complete")).is_err());
            }
            drop(p);
            let mut p = ps_db::Partition::open(&path, "device")?;
            assert_eq!(
                content_inventory(&p, &status)?["books"][0]["reason"],
                "cleanup_failed"
            );
            cloud.1.borrow_mut().take();
            if manual {
                delete_cloud_book(&p, &cloud, "dest", status.clone(), &id)?;
            } else {
                update_policy(&p, status.clone(), &json!({"syncBookFiles":false}))?;
                sync_originals(&mut p, |_| unreachable!(), &cloud, "a", "dest")?;
            }
            assert!(!cloud.list("")?.iter().any(|k| k.starts_with(&prefix)));
            assert_eq!(get(&p, &uploaded, V::Null)?, V::Null);
            let item = &content_inventory(&p, &status)?["books"][0];
            assert_eq!(item["cloudAvailable"], false);
            assert_eq!(item["state"], "excluded");
        }
        Ok(())
    }

    #[test]
    fn peer_tombstone_suppresses_stale_upload_until_explicit_restore() -> Result<()> {
        let root = tempfile::tempdir()?;
        let source = root.path().join("book.txt");
        std::fs::write(&source, b"same original")?;
        let (mut a, id, status) = original_fixture(&root.path().join("a"), &source, "a")?;
        let (mut b, other, _) = original_fixture(&root.path().join("b"), &source, "b")?;
        assert_eq!(id, other);
        let cloud = TestCloud::default();
        let open = |_: &str| -> Result<std::fs::File> { unreachable!() };
        sync_originals(&mut a, open, &cloud, "a", "dest")?;
        sync_originals(&mut b, open, &cloud, "b", "dest")?;
        assert_eq!(
            content_inventory(&b, &status)?["books"][0]["state"],
            "synced"
        );
        delete_cloud_book(&a, &cloud, "dest", status.clone(), &id)?;
        for _ in 0..2 {
            sync_originals(&mut b, open, &cloud, "b", "dest")?;
            let result = content_inventory(&b, &status)?;
            assert_eq!(result["books"][0]["state"], "excluded");
            assert_eq!(result["books"][0]["remoteStored"], false);
            assert_eq!(result["policy"]["excludedBookIds"], json!([id]));
            assert!(cloud.get(&format!("vault/books/{id}/complete")).is_err());
        }
        let other_cloud = TestCloud::default();
        // Losing the entire remote collection is not user consent to upload again.
        sync_originals(&mut b, open, &other_cloud, "b", "dest")?;
        assert!(other_cloud.list("")?.is_empty());
        assert_eq!(
            content_inventory(&b, &status)?["books"][0]["state"],
            "excluded"
        );
        set(&b, ORIGINALS_DESTINATION, &json!("another"))?;
        sync_originals(&mut b, open, &other_cloud, "b", "another")?;
        assert_eq!(
            content_inventory(&b, &status)?["books"][0]["state"],
            "synced"
        );
        set(&b, ORIGINALS_DESTINATION, &json!("dest"))?;
        update_policy(&b, status.clone(), &json!({"excludedBookIds":[]}))?;
        sync_originals(&mut b, open, &cloud, "b", "dest")?;
        assert!(ps_sync_byos::originals::book_deletions(&cloud)?.is_empty());
        sync_originals(&mut a, open, &cloud, "a", "dest")?;
        assert_eq!(
            content_inventory(&a, &status)?["books"][0]["state"],
            "synced"
        );
        assert_eq!(cloud.get(&format!("vault/books/{id}/0"))?, b"same original");
        Ok(())
    }

    #[test]
    fn recovered_copy_inventory_and_cloud_deletion_are_scoped() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(&root.path().join("p"), "device")?;
        prepare(&p)?;
        let path = root.path().join("original.txt");
        std::fs::write(&path, b"original text")?;
        let id = ps_importer::import(&mut p, &path, ps_importer::Mode::Copy)?;
        p.db.execute("DELETE FROM assets WHERE kind='source_book'", [])?;
        let mut omissions = Omissions::default();
        let open = |_: &str| -> Result<std::fs::File> { panic!("not a link") };
        let book = originals(&p)?.pop().unwrap();
        assert!(verified_original(&p, &book, &mut omissions, open)?.is_some());
        p.db.execute("DELETE FROM file_bindings", [])?;
        let status = connected("webdav", "host", &json!({}));
        set(&p, "byos", &status)?;
        set(&p, "device", &json!("d"))?;
        set(&p, ORIGINALS_DESTINATION, &json!("dest"))?;
        assert_eq!(
            content_inventory(&p, &status)?["books"][0]["state"],
            "pending_upload"
        );
        let cloud = TestCloud::default();
        assert!(
            sync_originals(&mut p, open, &cloud, "d", "dest")?
                .books
                .is_empty()
        );
        assert_eq!(
            p.db.query_row(
                "SELECT digest FROM assets WHERE kind='source_book'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            book.identity
        );
        let result = content_inventory(&p, &status)?;
        assert_eq!(result["counts"]["syncedOriginals"], 1);
        assert_eq!(result["books"][0]["remoteStored"], true);
        assert_eq!(result["books"][0]["fileSizeBytes"], 13);
        cloud.put_new(&format!("vault/books/{id}/extra"), b"extra")?;
        cloud.put_new("vault/books/another/0", b"other")?;
        set(&p, &format!("uploaded:another:d:{id}"), &json!(true))?;
        let result = delete_cloud_book(&p, &cloud, "dest", status, &id)?;
        assert_eq!(result["counts"]["excludedOriginals"], 1);
        assert_eq!(result["books"][0]["includeOriginal"], false);
        assert_eq!(result["books"][0]["remoteStored"], false);
        assert_eq!(get(&p, &format!("uploaded:another:d:{id}"), V::Null)?, true);
        assert!(
            sync_originals(&mut p, open, &cloud, "d", "dest")?
                .books
                .is_empty()
        );
        assert!(
            cloud
                .list("")?
                .contains(&"vault/books/another/0".to_owned())
        );
        assert!(
            !cloud
                .list("")?
                .iter()
                .any(|s| s.starts_with(&format!("vault/books/{id}/")))
        );
        assert!(ps_sync_byos::originals::book_deletions(&cloud)?.contains_key(&id));
        update_policy(
            &p,
            get(&p, "byos", V::Null)?,
            &json!({"excludedBookIds":[]}),
        )?;
        assert!(
            sync_originals(&mut p, open, &cloud, "d", "dest")?
                .books
                .is_empty()
        );
        assert_eq!(cloud.get(&format!("vault/books/{id}/0"))?, b"original text");
        assert!(verified_original(&p, &book, &mut omissions, open)?.is_some());
        Ok(())
    }

    #[test]
    fn missing_cloud_original_reports_book_and_exclusion_clears_error() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        p.db.execute("INSERT INTO local_books(id,source_kind,stable_identity,title,format,availability,created_at)
            VALUES('one','local',?,'Story','TXT','missing',1)",[format!("sha256:{}:3","a".repeat(64))])?;
        let mut status = connected("webdav", "host", &json!({}));
        assert_eq!(
            content_inventory(&p, &status)?["books"][0]["state"],
            "pending_download"
        );
        let cloud = TestCloud::default();
        sync_originals(&mut p, |_| unreachable!(), &cloud, "d", "dest")?.report(&mut status);
        assert_eq!(status["omissionReasons"], json!({"remote_missing":1}));
        assert_eq!(
            status["omittedBooks"],
            json!([{"bookId":"one","title":"Story","reason":"remote_missing"}])
        );
        assert_eq!(
            content_inventory(&p, &status)?["books"][0]["state"],
            "error"
        );
        let status = update_policy(&p, status, &json!({"excludedBookIds":["one"]}))?;
        assert_eq!(status["omittedBookFiles"], 0);
        assert_eq!(
            content_inventory(&p, &status)?["books"][0]["state"],
            "excluded"
        );
        assert!(
            sync_originals(&mut p, |_| unreachable!(), &cloud, "d", "dest")?
                .books
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn linked_original_is_frozen_verified_and_never_exports_its_path() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(&root.path().join("library"), "device")?;
        let source = root.path().join("linked.txt");
        std::fs::write(&source, "original text")?;
        let id = ps_importer::import(&mut p, &source, ps_importer::Mode::Link)?;
        let mut omitted = Omissions::default();
        let open = |uri: &str| -> Result<std::fs::File> { Ok(std::fs::File::open(uri)?) };
        let book = originals(&p)?.pop().context("linked book")?;
        let frozen = verified_original(&p, &book, &mut omitted, open)?.context("readable")?;
        std::fs::write(&source, "modified text")?;
        assert_eq!(std::fs::read(frozen.path())?, b"original text");
        let mut archive = Vec::new();
        Journal::open(&p.db)?.export(&mut archive, &[frozen.path()])?;
        assert!(!String::from_utf8_lossy(&archive).contains(root.path().to_str().unwrap()));
        assert!(verified_original(&p, &book, &mut omitted, open)?.is_none());
        p.db.execute(
            "UPDATE file_bindings SET status='permission_lost' WHERE book_id=?",
            [&id],
        )?;
        p.db.execute("UPDATE local_books SET file_size_bytes=0", [])?;
        std::fs::write(&source, "original text")?;
        let inaccessible = originals(&p)?.pop().unwrap();
        assert!(verified_original(&p, &inaccessible, &mut omitted, open)?.is_some());
        assert!(
            verified_original(&p, &inaccessible, &mut omitted, |_| Err(
                std::io::Error::from(std::io::ErrorKind::PermissionDenied).into()
            ))?
            .is_none()
        );
        let mut report = json!({});
        omitted.report(&mut report);
        assert_eq!(
            report["omissionReasons"],
            json!({"changed":1,"permission_lost":1})
        );
        p.db.execute(
            "UPDATE local_books SET status='taken_down' WHERE id=?",
            [&id],
        )?;
        assert!(originals(&p)?.is_empty());
        Ok(())
    }

    #[test]
    fn restore_counts_committed_edits_only_and_ignores_validation_probes() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        p.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('old','note','before',1)",
            [],
        )?;
        track_restore(&p.db)?;
        p.db.execute_batch(
            "SAVEPOINT probe;
            INSERT INTO marks(id,kind,note,updated_at) VALUES('discard','note','probe',1);
            ROLLBACK TO probe; RELEASE probe;
            UPDATE marks SET note='after'; UPDATE marks SET updated_at=2;
            INSERT INTO shelves(id,name,sort_order,created_at) VALUES('s','group',1,1);
            UPDATE shelves SET deleted_at=1;",
        )?;
        assert_eq!(restored_counts(&p.db, &Default::default())?, [0, 1, 0]);
        stop_tracking(&p.db)?;
        Ok(())
    }

    #[test]
    fn damaged_book_does_not_prevent_other_imports_or_retry() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut src = ps_db::Partition::open(&root.path().join("src"), "device")?;
        let mut dst = ps_db::Partition::open(&root.path().join("dst"), "device")?;
        let first = root.path().join("first.txt");
        let second = root.path().join("second.txt");
        let third = root.path().join("third.txt");
        for (path, bytes) in [
            (&first, "first book"),
            (&second, "second book"),
            (&third, "third book"),
        ] {
            std::fs::write(path, bytes)?;
            ps_importer::import(&mut src, path, ps_importer::Mode::Copy)?;
        }
        let journal = Journal::open(&src.db)?;
        let mut archive = Vec::new();
        journal.export(&mut archive, &[&first, &second, &third])?;
        let mut damaged = archive.clone();
        let offset = damaged
            .windows(11)
            .rposition(|s| s == b"second book")
            .context("book")?;
        damaged[offset] ^= 1;
        let partial = restore_backup(&mut dst, damaged.as_slice())?;
        assert_eq!(partial["booksRestored"], 2);
        assert_eq!(partial["booksFailed"], 1);
        assert_eq!(partial["failedBookIds"].as_array().unwrap().len(), 1);
        assert_eq!(
            restore_backup(&mut dst, archive.as_slice())?["booksRestored"],
            1
        );
        assert_eq!(
            restore_backup(&mut dst, archive.as_slice())?["booksRestored"],
            0
        );
        assert_eq!(
            dst.db
                .query_row("SELECT count(*) FROM journal_restore_failures", [], |r| {
                    r.get::<_, usize>(0)
                })?,
            0
        );
        Ok(())
    }

    #[test]
    fn backup_export_recognizes_picker_and_publish_cancellation_only() -> Result<()> {
        for message in [
            "save_cancelled",
            "cancelled",
            "Backup export cancelled",
            "plugin rejected invoke: Backup export cancelled",
        ] {
            let error = anyhow::anyhow!(message).context("backup export");
            assert_eq!(backup_export_error(error)?, json!({"cancelled":true}));
        }
        let failure = anyhow::anyhow!("no space left on device");
        assert!(
            backup_export_error(
                anyhow::Error::new(std::io::Error::other("save_cancelled")).context("publish")
            )
            .is_err()
        );
        assert!(backup_export_error(std::io::Error::other("cancelled").into()).is_err());
        assert!(backup_export_error(anyhow::anyhow!("write failed: cancelled")).is_err());
        assert!(backup_export_error(anyhow::anyhow!("disk error").context("cancelled")).is_err());
        assert_eq!(
            backup_export_error(failure).unwrap_err().to_string(),
            "no space left on device"
        );
        Ok(())
    }

    #[test]
    fn backup_ticket_binds_a_frozen_file_and_cancel_releases_it() -> Result<()> {
        let t = tempfile::tempdir()?;
        let src = ps_db::Partition::open(&t.path().join("a"), "device")?;
        let mut dst = ps_db::Partition::open(&t.path().join("b"), "device")?;
        src.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('a','note','first',0)",
            [],
        )?;
        let path = t.path().join("test.psv3");
        Journal::open(&src.db)?.export(std::fs::File::create(&path)?, &[])?;
        let mut ui = BackupSession::default();
        let preview = json!({"action":"preview"});
        let pick = || Ok(Some(std::fs::File::open(&path)?));
        let first = ui.handle(&mut dst, &preview, pick)?;
        assert_eq!(first["preview"]["marks"], 1);
        let cancel = json!({"action":"cancel","ticket":first["ticket"]});
        let cancelled = json!({"restored":false,"cancelled":true});
        assert_eq!(ui.handle(&mut dst, &cancel, || unreachable!())?, cancelled);
        assert!(ui.pending.is_none());
        let second = ui.handle(&mut dst, &preview, pick)?;
        ui.handle(&mut dst, &cancel, || unreachable!())?;
        assert!(ui.pending.is_some());
        std::fs::write(path, "substitute")?;
        let apply = json!({"action":"restore","ticket":second["ticket"]});
        assert_eq!(
            ui.handle(&mut dst, &apply, || unreachable!())?["marksRestored"],
            1
        );
        assert!(ui.handle(&mut dst, &apply, || unreachable!()).is_err());
        assert_eq!(ui.handle(&mut dst, &preview, || Ok(None))?, cancelled);
        Ok(())
    }

    #[test]
    fn zip_limit_cannot_turn_trailing_data_into_clean_eof() {
        let mut reader = ZipMember {
            inner: &b"PSV3extra"[..],
            remaining: 4,
        };
        assert!(reader.read_to_end(&mut Vec::new()).is_err());
    }

    #[test]
    fn finish_failed_attempt_records_terminal_status_for_setup_errors() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let attempt = management::begin_attempt(&p, "acct", "gdrive", "book")?;
        let error = finish_failed_attempt(
            &p,
            &attempt,
            "acct",
            "dest",
            "gdrive",
            "originals",
            "book",
            "2027-01-01T00:00:00Z",
            42,
            anyhow::anyhow!("unknown book"),
        );
        assert_eq!(error.to_string(), "unknown book");
        let rows = attempts::list_attempts(&p, Some("acct"), 1)?;
        assert_eq!(rows[0]["attemptId"], attempt);
        assert_eq!(rows[0]["outcome"], "error");
        assert_eq!(rows[0]["phase"], "originals");
        assert!(rows[0]["finishedAt"].is_number());
        let history = management::list_history(&p)?;
        assert_eq!(history["entries"][0]["id"], attempt);
        assert_eq!(history["entries"][0]["outcome"], "error");

        let success = management::begin_attempt(&p, "acct", "gdrive", "manual")?;
        assert_eq!(
            commit_attempt_success(
                &p,
                &success,
                attempts::AttemptUpdate::success(),
                "ok",
                false,
            )?,
            "ok"
        );
        assert_eq!(
            attempts::list_attempts(&p, Some("acct"), 1)?[0]["outcome"],
            "success"
        );
        Ok(())
    }

    #[test]
    fn extension_tree_walk_is_complete_and_ignores_unrelated_files() -> Result<()> {
        struct Tree;
        impl Cloud for Tree {
            fn list(&self, prefix: &str) -> Result<Vec<String>> {
                let base = "vault/extensions/v1/";
                if prefix == base {
                    return Ok(vec![
                        format!("{base}habits/"),
                        format!("{base}future/"),
                        format!("{base}notes.json"),
                    ]);
                }
                ensure!(!prefix.contains("future"));
                if prefix.ends_with("habits/") {
                    return Ok((0..200).map(|n| format!("{prefix}w{n}/")).collect());
                }
                Ok(vec![
                    format!("{prefix}{:020}-{}.json", 1, "a".repeat(64)),
                    format!("{prefix}notes.json"),
                ])
            }
            fn get(&self, _: &str) -> Result<Vec<u8>> {
                unreachable!()
            }
            fn put_new(&self, _: &str, _: &[u8]) -> Result<()> {
                unreachable!()
            }
            fn delete(&self, _: &str) -> Result<()> {
                unreachable!()
            }
        }
        assert_eq!(
            extension_listing(&Tree, &SyncControl::default())?.len(),
            200
        );
        Ok(())
    }

    #[test]
    fn received_extension_loss_is_repaired_once_without_the_original_writer() -> Result<()> {
        let root = tempfile::tempdir()?;
        let cloud = TestCloud::default();
        let open = |name: &str| -> Result<_> {
            let p = ps_db::Partition::open(&root.path().join(name), "device")?;
            prepare(&p)?;
            extensions::ensure_schema(&p.db)?;
            Ok(p)
        };
        let run = |p, writer| {
            sync_extensions(
                p,
                &cloud,
                "dest",
                writer,
                ExtensionPolicy::default(),
                &SyncControl::default(),
            )
        };
        let original = open("a")?;
        extensions::habits::save_idle_minutes(&original.db, 5, false)?;
        run(&original, "a")?;
        let peer = open("b")?;
        run(&peer, "b")?;
        let deferred = open("deferred")?;
        let paused = || {
            sync_extensions(
                &deferred,
                &cloud,
                "dest",
                "deferred",
                ExtensionPolicy {
                    reading_habits: false,
                    ..Default::default()
                },
                &SyncControl::default(),
            )
        };
        paused()?;
        cloud
            .0
            .borrow_mut()
            .retain(|key, _| !key.starts_with("vault/extensions/v1/habits/"));
        run(&peer, "b")?;
        let after = cloud.list("")?;
        run(&peer, "b")?;
        assert_eq!(cloud.list("")?, after);
        let fresh = open("c")?;
        run(&fresh, "c")?;
        assert_eq!(
            extensions::habits::export_habits(&fresh.db)?.and_then(|h| h.idle_pause_minutes),
            Some(5)
        );
        cloud
            .0
            .borrow_mut()
            .retain(|key, _| !key.starts_with("vault/extensions/v1/habits/"));
        paused()?;
        assert!(extensions::habits::export_habits(&deferred.db)?.is_none());
        run(&deferred, "deferred")?;
        let reenabled = cloud.list("")?;
        assert!(
            reenabled
                .iter()
                .any(|k| k.starts_with("vault/extensions/v1/habits/deferred/"))
        );
        run(&deferred, "deferred")?;
        assert_eq!(cloud.list("")?, reenabled);
        Ok(())
    }

    #[test]
    fn extension_loss_rotates_only_affected_writer_and_checks_cached_digests() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        extensions::ensure_schema(&p.db)?;
        let cloud = TestCloud::default();
        let run = || {
            sync_extensions(
                &p,
                &cloud,
                "dest",
                "writer",
                ExtensionPolicy::default(),
                &SyncControl::default(),
            )
        };
        extensions::habits::save_idle_minutes(&p.db, 5, false)?;
        run()?;
        run()?;
        let base = "vault/extensions/v1/habits/";
        let old = cloud
            .0
            .borrow()
            .keys()
            .find(|k| k.starts_with(base))
            .unwrap()
            .clone();
        let bytes = cloud.0.borrow_mut().remove(&old).unwrap();
        cloud.0.borrow_mut().insert(
            "vault/extensions/v1/future/w/00000000000000000001-a.json".into(),
            vec![],
        );
        run()?;
        let new = cloud
            .0
            .borrow()
            .keys()
            .find(|k| k.starts_with(base))
            .unwrap()
            .clone();
        assert_ne!(old, new);
        run()?;
        let peer_root = tempfile::tempdir()?;
        let peer = ps_db::Partition::open(peer_root.path(), "device")?;
        prepare(&peer)?;
        sync_extensions(
            &peer,
            &cloud,
            "dest",
            "peer",
            ExtensionPolicy::default(),
            &SyncControl::default(),
        )?;
        assert_eq!(
            extensions::habits::export_habits(&peer.db)?
                .unwrap()
                .idle_pause_minutes,
            Some(5)
        );
        let collision = format!("{}-{}.json", new.split_once('-').unwrap().0, "0".repeat(64));
        cloud.0.borrow_mut().insert(collision.clone(), bytes);
        assert!(run().is_err());
        cloud.0.borrow_mut().remove(&collision);
        cloud.0.borrow_mut().insert(
            format!("{base}bad/{:020}-{}.json", 1, "b".repeat(64)),
            vec![],
        );
        assert!(run().is_err());
        Ok(())
    }

    #[test]
    fn extension_gap_cannot_hide_behind_cached_receipts_or_advance_the_writer() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let cloud = TestCloud::default();
        let run = || {
            sync_extensions(
                &p,
                &cloud,
                "dest",
                "writer",
                ExtensionPolicy::default(),
                &SyncControl::default(),
            )
        };
        for n in [3, 5, 10] {
            extensions::habits::save_idle_minutes(&p.db, n, false)?;
            run()?;
        }
        run()?;
        let mut keys = extension_listing(&cloud, &SyncControl::default())?;
        let middle = keys.remove(
            keys.iter()
                .position(|k| extension_key(k) == Some(("habits", "writer", 2)))
                .unwrap(),
        );
        verify_extension_listing(&p, &cloud, "dest", &SyncControl::default(), &mut keys)?;
        assert!(keys.contains(&middle));
        let bytes = cloud.0.borrow_mut().remove(&middle).unwrap();
        let before = cloud.0.borrow().clone();
        extensions::habits::save_idle_minutes(&p.db, 0, false)?;
        assert_eq!(run().unwrap_err().to_string(), "journal_gap");
        assert_eq!(*cloud.0.borrow(), before);
        cloud.0.borrow_mut().insert(middle, bytes);
        run()?;
        Ok(())
    }

    #[test]
    fn confirmed_generation_loss_without_journal_and_legacy_opt_out() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        Journal::open(&p.db)?;
        pending_schema(&p)?;
        set(
            &p,
            "byos",
            &json!({"connected":true,"autoSyncOnLaunch":false}),
        )?;
        assert_eq!(SyncPolicy::load(&p)?.auto_sync_mode, "off");
        let status = update_policy(
            &p,
            empty(),
            &json!({"autoSyncMode":"launch","autoSyncOnLaunch":false}),
        )?;
        assert_eq!(status["autoSyncOnLaunch"], true);
        assert_eq!(
            update_policy(&p, status, &json!({"autoSyncOnLaunch":false}))?["syncPolicy"]["autoSyncMode"],
            "off"
        );
        let stream = stream_id("device", "dest");
        let cloud = TestCloud::default();
        set(&p, "uploaded:dest:device:legacy", &json!(true))?;
        set(&p, "uploaded:other:device:legacy", &json!(true))?;
        install_generation_marker(&p, &cloud, "dest", &stream, "device")?;
        assert!(get(&p, "uploaded:dest:device:legacy", V::Null)?.is_null());
        assert_eq!(get(&p, "uploaded:other:device:legacy", V::Null)?, true);
        assert_eq!(drive_generation(&p, &cloud, "dest", &stream)?.0, stream);
        cloud.0.borrow_mut().clear();
        install_generation_marker(&p, &cloud, "dest", &stream, "device")?;
        assert!(cloud.0.borrow().is_empty());
        let next = drive_generation(&p, &cloud, "dest", &stream)?.0;
        assert_ne!(next, stream);
        assert_eq!(drive_generation(&p, &cloud, "dest", &next)?.0, next);
        Ok(())
    }

    #[test]
    fn overview_combines_scoped_operations_and_commits_the_final_attempt() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        Journal::open(&p.db)?;
        let status = json!({"connected":true});
        set(&p, "byos", &status)?;
        let attempt = management::begin_attempt(&p, "account", "webdav", "book")?;
        assert_eq!(journal_status(&p, status.clone())?["pendingKnown"], false);
        management::bind_attempt_root(&p, &attempt, "account", "root")?;
        extensions::ensure_schema(&p.db)?;
        extensions::habits::save_idle_minutes(&p.db, 5, false)?;
        extensions::journal::capture_snapshot(&p.db, "root", "writer", ExtensionPolicy::default())?;
        let pending = json!(deletions::Deletion::PeerPending);
        for dest in ["root", "elsewhere"] {
            set(
                &p,
                &format!("byos_delete:{dest}:{}", "a".repeat(64)),
                &pending,
            )?;
        }
        let before = journal_status(&p, status.clone())?;
        assert_eq!(before["pendingDeletions"], 1);
        let count = before["pendingExtensionOps"].as_u64().unwrap();
        assert!(count > 0);
        assert_eq!(
            before["pendingOps"],
            before["pendingMainOps"].as_u64().unwrap() + count + 1
        );
        let disabled = ExtensionPolicy {
            reading_habits: false,
            ..Default::default()
        };
        set(&p, "byos_extension_policy_v1", &json!(disabled))?;
        let mut report = SyncOriginalsReport::default();
        report
            .omissions
            .books
            .push(json!({"bookId":"one","reason":"remote_missing"}));
        let queued = attempts::record_start(&p, "account", "unknown", "manual")?;
        let committed = commit_sync_report(&p, &attempt, "account", status, &report, true)?;
        assert_eq!(committed.status["latestAttempt"]["attemptId"], attempt);
        assert_eq!(
            attempts::receipt(&p, "account", &queued)?["outcome"],
            "running"
        );
        assert!(committed.partial);
        assert_eq!(committed.status["pendingExtensionOps"], count - 1);
        assert_eq!(committed.status["latestAttempt"]["outcome"], "partial");
        assert_eq!(committed.status["latestAttempt"]["omittedCount"], 1);
        let second = management::begin_attempt(&p, "account", "webdav", "manual")?;
        p.db.execute_batch("CREATE TEMP TRIGGER fail_finish BEFORE UPDATE ON byos_sync_attempts BEGIN SELECT RAISE(ABORT,'failed write'); END;")?;
        assert!(
            commit_sync_report(
                &p,
                &second,
                "account",
                json!({"connected":true,"lastSyncAt":"rolled-back"}),
                &report,
                false
            )
            .is_err()
        );
        assert!(get(&p, "byos", V::Null)?["lastSyncAt"].is_null());
        Ok(())
    }

    #[test]
    fn repair_republishes_deletions_without_reversing_explicit_restores() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        Journal::open(&p.db)?;
        pending_schema(&p)?;
        let cloud = TestCloud::default();
        let stream = stream_id("device", "dest");
        set(&p, &state_key("dest", "generationMarker"), &json!(stream))?;
        let hash = "a".repeat(64);
        let restored = "b".repeat(64);
        let reserved = "c".repeat(64);
        set(
            &p,
            &format!("byos_delete:dest:{reserved}"),
            &json!(deletions::Deletion::Pending {
                identity: format!("sha256:{reserved}:1"),
                token: "2".repeat(32),
                published: true
            }),
        )?;
        let token = "1".repeat(32);
        for h in [&hash, &restored] {
            set(
                &p,
                &format!("byos_delete:dest:{h}"),
                &json!(deletions::Deletion::Deleted(vec![token.clone()])),
            )?;
        }
        cloud.put_new(
            &format!("vault/books/{restored}/complete"),
            format!("sha256:{restored}:1").as_bytes(),
        )?;
        drive_generation(&p, &cloud, "dest", &stream)?;
        let control = SyncControl::default();
        control
            .cancel
            .store(true, std::sync::atomic::Ordering::Release);
        assert!(deletions::restore_after_wipe(&p, &cloud, "dest", &control).is_err());
        deletions::restore_after_wipe(&p, &cloud, "dest", &SyncControl::default())?;
        let seen = ps_sync_byos::originals::book_deletions(&cloud)?;
        assert_eq!(seen[&hash].markers, [token]);
        assert_eq!(seen[&reserved].markers, ["2".repeat(32)]);
        assert!(seen[&reserved].pending.is_empty());
        assert!(!seen.contains_key(&restored));
        assert_eq!(
            get(&p, &state_key("dest", "restoreDeletions"), V::Null)?,
            false
        );
        Ok(())
    }

    #[test]
    fn repair_generation_resets_extension_delivery_state() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(root.path(), "device")?;
        prepare(&p)?;
        let cloud = TestCloud::default();
        let destination = drive_checkpoint_key("same", "folder");
        let stream = stream_id("local", &destination);
        p.db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('m1','note','first',1)",
            [],
        )?;
        transfer_metadata(&p, &cloud, &stream, &destination)?;
        assert_eq!(cloud.0.borrow().len(), 1);

        ps_sync_byos::extensions::ensure_schema(&p.db)?;
        p.db.execute(
            "INSERT INTO ext_confirmed_heads VALUES(?1,'translation.book.v1','book',1,'digest')",
            [&destination],
        )?;
        p.db.execute(
            "INSERT INTO ext_sent VALUES(?1,'vault/extensions/v1/translation','op')",
            [&destination],
        )?;
        p.db.execute(
            "INSERT INTO ext_upload_receipts VALUES(?1,'vault/extensions/v1/translation','writer',1,'digest')",
            [&destination],
        )?;
        p.db.execute(
            "INSERT INTO ext_uploads VALUES(?1,'vault/extensions/v1/translation','writer','{}')",
            [&destination],
        )?;
        p.db.execute(
            "INSERT INTO ext_stream_checkpoint VALUES(?1,'vault/extensions/v1/translation','writer','outgoing',1,'digest')",
            [&destination],
        )?;
        p.db.execute(
            "INSERT INTO ext_local_heads VALUES('translation.book.v1','book','digest',7)",
            [],
        )?;

        cloud.0.borrow_mut().clear();
        let (repair, _) = drive_generation(&p, &cloud, &destination, &stream)?;
        assert_ne!(repair, stream);
        let cleared: i64 = p.db.query_row(
            "SELECT (SELECT count(*) FROM ext_confirmed_heads WHERE destination=?1)
                  + (SELECT count(*) FROM ext_sent WHERE destination=?1)
                  + (SELECT count(*) FROM ext_upload_receipts WHERE destination=?1)
                  + (SELECT count(*) FROM ext_uploads WHERE destination=?1)
                  + (SELECT count(*) FROM ext_stream_checkpoint WHERE destination=?1 AND direction='outgoing')",
            [&destination],
            |r| r.get(0),
        )?;
        assert_eq!(cleared, 0);
        let kept: (String, u64) = p.db.query_row(
            "SELECT payload_digest,generation FROM ext_local_heads
             WHERE entity_kind='translation.book.v1' AND entity_id='book'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(kept, ("digest".into(), 7));
        Ok(())
    }
}
