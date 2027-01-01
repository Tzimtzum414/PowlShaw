//! Drive's drive.file namespace is flat. The complete BYOS path is the file name.
use super::{
    Cloud, CloudObjectMissing, GoogleDrive, NetworkConfig, default_network_config, object_limit,
    proxy_failure, read_cloud_response, safe_cloud_path as safe, system_proxy::CloudClient,
};
use anyhow::{Context, Result, ensure};
use reqwest::{
    StatusCode,
    blocking::{RequestBuilder, Response},
    header::CONTENT_TYPE,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, PoisonError, RwLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const API: &str = "https://www.googleapis.com/drive/v3";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3";
const ROOT: &str = "PowlShaw";
const FOLDER: &str = "application/vnd.google-apps.folder";
const MAX_JSON: usize = 4 << 20;
const MAX_DRIVE_PAGES: usize = 100;
const MAX_KEYS: usize = 100_000;

pub type Refresher = Box<dyn Fn() -> Result<String> + Send + Sync>;

/// Response to a refresh grant. Never derive Debug for credential material.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveRefresh {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: u64,
}

pub struct DriveCredential {
    pub access_token: String,
    pub refresh_token: String,
    /// Unix seconds, with a 60-second clock skew allowance.
    pub expires_at: u64,
}

fn valid_token(token: &str) -> bool {
    !token.is_empty() && token.bytes().all(|b| b.is_ascii_graphic())
}

/// Bind these callbacks to the same account and destination. Load from the
/// credential store on every rotation and atomically persist the complete
/// replacement before allowing any waiting request to use it.
pub fn credential_refresher(
    load: impl Fn() -> Result<String> + Send + Sync + 'static,
    exchange: impl Fn(&str) -> Result<DriveRefresh> + Send + Sync + 'static,
    persist: impl Fn(&DriveCredential) -> Result<()> + Send + Sync + 'static,
) -> Refresher {
    Box::new(move || {
        let previous = load()?;
        ensure!(valid_token(&previous), "refresh_unavailable");
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs();
        let grant = exchange(&previous)?;
        let refresh_token = grant.refresh_token.unwrap_or(previous);
        ensure!(
            valid_token(&grant.access_token) && valid_token(&refresh_token) && grant.expires_in > 0,
            "invalid Drive refresh response"
        );
        let expires_at = now
            .checked_add(grant.expires_in.saturating_sub(60))
            .context("invalid Drive expiry")?;
        let credential = DriveCredential {
            access_token: grant.access_token,
            refresh_token,
            expires_at,
        };
        persist(&credential)?;
        Ok(credential.access_token)
    })
}

/// Only fixed codes, status and parsed delay may leave the adapter.
#[derive(Debug)]
pub struct DriveHttpError {
    pub code: &'static str,
    pub status: u16,
    pub retry_after: Option<u64>,
}

impl std::fmt::Display for DriveHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} (Drive HTTP {})", self.code, self.status)?;
        if let Some(seconds) = self.retry_after {
            write!(f, " retry_after={seconds}; Retry-After: {seconds}")?;
        }
        Ok(())
    }
}
impl std::error::Error for DriveHttpError {}

// Missing diagnostic bodies and ambiguous receipts have provider-specific
// fallbacks, but neither should swallow cancellation while reading.
fn optional_body(result: Result<Vec<u8>>) -> Result<Option<Vec<u8>>> {
    match result {
        Err(error) if error.is::<super::SyncCancelled>() => Err(error),
        other => Ok(other.ok()),
    }
}

fn forbidden(response: Response) -> Result<&'static str> {
    if response
        .headers()
        .get(reqwest::header::WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("insufficient_scope"))
    {
        return Ok("insufficient_scope");
    }
    let Some(body) = optional_body(CloudClient::read_error_body(response, 64 << 10))?
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
    else {
        return Ok("file_permission");
    };
    let error = &body["error"];
    for reason in ["errors", "details"]
        .into_iter()
        .filter_map(|key| error[key].as_array())
        .flatten()
        .filter_map(|item| item["reason"].as_str())
        .chain(error["reason"].as_str())
    {
        match reason {
            "storageQuotaExceeded" | "STORAGE_QUOTA_EXCEEDED" => return Ok("storage_quota"),
            "rateLimitExceeded"
            | "userRateLimitExceeded"
            | "dailyLimitExceeded"
            | "sharingRateLimitExceeded"
            | "quotaExceeded"
            | "RATE_LIMIT_EXCEEDED" => return Ok("rate_limited"),
            "insufficientPermissions"
            | "ACCESS_TOKEN_SCOPE_INSUFFICIENT"
            | "insufficient_scope" => return Ok("insufficient_scope"),
            _ => {}
        }
    }
    Ok("file_permission")
}

fn checked(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    if status == StatusCode::PROXY_AUTHENTICATION_REQUIRED {
        // Preserve the typed proxy status used by test_connection.
        response
            .error_for_status_ref()
            .map_err(reqwest::Error::without_url)?;
    }
    let retry_after = CloudClient::retry_after(&response);
    let code = match status.as_u16() {
        401 => "auth_expired",
        403 => forbidden(response)?,
        404 => "drive_not_found",
        410 => "drive_gone",
        429 => "rate_limited",
        503 => "gdrive_unavailable",
        _ => "drive_http_error",
    };
    Err(DriveHttpError {
        code,
        status: status.as_u16(),
        retry_after,
    }
    .into())
}

fn stale(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<DriveHttpError>()
        .is_some_and(|e| matches!(e.status, 404 | 410))
}

// Compare the stream first, then the numeric epoch and sequence. Keep a total
// order even when old or malformed names occur alongside canonical segments.
fn journal_order(path: &str) -> (&str, Option<(u64, u64)>, &str) {
    let Some((stream, file)) = path.rsplit_once('/') else {
        return (path, None, path);
    };
    let segment = || {
        let mut parts = file.strip_suffix(".ndjson")?.split('-');
        let epoch = parts.next()?.parse::<u64>().ok()?;
        let seq = parts.next()?.parse::<u64>().ok()?;
        let digest = parts.next()?;
        (epoch > 0 && seq > 0 && !digest.is_empty() && parts.next().is_none())
            .then_some((epoch, seq))
    };
    (stream, segment(), path)
}

#[derive(Debug)]
struct AmbiguousUpload;

impl std::fmt::Display for AmbiguousUpload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ambiguous Drive upload")
    }
}
impl std::error::Error for AmbiguousUpload {}

fn reconciliation_delay(error: &anyhow::Error, config: &NetworkConfig) -> Option<Duration> {
    if let Some(http) = error.downcast_ref::<DriveHttpError>() {
        if !matches!(http.status, 404 | 408 | 410 | 429 | 500..=599) {
            return None;
        }
        let seconds = http.retry_after.unwrap_or(0);
        // Leave long cooldowns to the caller with the original retry_after.
        if seconds > config.max_retry_after_seconds() {
            return None;
        }
        return Some(Duration::from_secs(seconds).max(Duration::from_millis(400)));
    }
    (error.is::<AmbiguousUpload>()
        || error
            .downcast_ref::<reqwest::Error>()
            .is_some_and(|e| !e.is_builder() && e.status().is_none()))
    .then_some(Duration::from_millis(400))
}

fn poisoned<T>(_: PoisonError<T>) -> anyhow::Error {
    anyhow::anyhow!("Drive state lock poisoned")
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveAccountInfo {
    #[serde(rename = "emailAddress")]
    pub email: Option<String>,
    pub display_name: Option<String>,
}

#[derive(Deserialize)]
struct About {
    user: DriveAccountInfo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Page {
    files: Vec<DriveFile>,
    next_page_token: Option<String>,
    #[serde(default)]
    incomplete_search: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DriveFile {
    id: String,
    name: String,
    mime_type: Option<String>,
    trashed: Option<bool>,
    #[serde(default)]
    app_properties: HashMap<String, String>,
}

pub(super) fn visit_pages(
    mut load: impl FnMut(Option<&str>) -> Result<Page>,
    mut visit: impl FnMut(DriveFile) -> Result<()>,
) -> Result<()> {
    let mut seen = HashSet::new();
    let mut token: Option<String> = None;
    let mut count = 0;
    loop {
        if let Some(control) = super::current_active_control() {
            control.check_cancelled()?;
        }
        let page = load(token.as_deref())?;
        ensure!(!page.incomplete_search, "incomplete Drive search");
        count += page.files.len();
        ensure!(
            count <= MAX_KEYS,
            "incomplete listing: Drive key limit exceeded"
        );
        for file in page.files {
            if let Some(control) = super::current_active_control() {
                control.check_cancelled()?;
            }
            visit(file)?;
        }
        let Some(next) = page.next_page_token else {
            return Ok(());
        };
        ensure!(
            seen.len() + 1 < MAX_DRIVE_PAGES,
            "incomplete listing: Drive page limit exceeded"
        );
        ensure!(!next.trim().is_empty(), "empty Drive page token");
        ensure!(
            seen.insert(Sha256::digest(&next)),
            "repeated Drive page token"
        );
        token = Some(next);
    }
}

fn valid_path(path: &str) -> bool {
    path.len() <= 512 && safe(path) && !path.contains("//")
}

fn valid_key(key: &str) -> bool {
    !key.is_empty() && !key.ends_with('/') && valid_path(key)
}

fn check_id(id: &str) -> Result<()> {
    ensure!(
        !id.is_empty()
            && id.len() <= 256
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b)),
        "invalid Drive id"
    );
    Ok(())
}

pub(super) fn literal(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
}

// Drive limits a custom property's UTF-8 key + value to 124 bytes. The native
// 65-byte stream id plus the segment digest already exceeds that in one key.
// Keep the name intact and split only the redundant ASCII property when needed.
fn properties(mut key: &str) -> HashMap<String, String> {
    let mut parts = HashMap::new();
    let mut name = "psKey".to_owned();
    while !key.is_empty() {
        let (part, tail) = key.split_at(key.len().min(124 - name.len()));
        parts.insert(name, part.to_owned());
        name = format!("psKey{}", parts.len() + 1);
        key = tail;
    }
    parts
}

impl DriveFile {
    fn matches_key(&self) -> bool {
        let parts = self
            .app_properties
            .keys()
            .filter(|k| k.starts_with("psKey"))
            .count();
        if parts == 0 {
            return true; // Name-only objects remain readable.
        }
        if parts == 1 {
            return self.app_properties.get("psKey") == Some(&self.name);
        }
        let expected = properties(&self.name);
        parts == expected.len()
            && expected
                .iter()
                .all(|(k, v)| self.app_properties.get(k) == Some(v))
    }
}

fn multipart(root: &str, key: &str, body: &[u8]) -> (String, Vec<u8>) {
    let mime = if key.ends_with(".ndjson") {
        "application/x-ndjson"
    } else {
        "application/octet-stream"
    };
    let metadata = json!({
        "name": key, "parents": [root], "mimeType": mime, "appProperties": properties(key)
    });
    let boundary = format!("ps-{:x}", Sha256::digest(body));
    let mut data = format!(
        "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{metadata}\r\n\
         --{boundary}\r\nContent-Type: {mime}\r\n\r\n"
    )
    .into_bytes();
    data.extend_from_slice(body);
    data.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/related; boundary={boundary}"), data)
}

const ROOT_FIELDS: &str = "id,name,mimeType,trashed,appProperties";

#[derive(Default)]
struct RootCandidates {
    marked: Option<String>,
    unmarked: Option<String>,
}

#[derive(Default)]
enum DriveRoot {
    #[default]
    Unknown,
    Cached(String),
    Confirmed(String),
}

type ObjectIds = HashMap<String, Vec<String>>;

struct AccessToken {
    value: String,
    refresh_failed: bool,
}

#[derive(PartialEq)]
enum RootIdentity {
    Marked,
    Legacy,
    Stale,
}

pub struct GoogleDriveRemote {
    client: CloudClient,
    api: String,
    upload: String,
    access_token: RwLock<Arc<AccessToken>>,
    refresher: Option<Refresher>,
    root: RwLock<DriveRoot>,
    pinned_root: Option<String>,
    ids: RwLock<BTreeMap<String, String>>,
    // Lock stripes keep each key's live lookup and create/delete together.
    creating: Box<[Mutex<()>; 32]>,
}

impl GoogleDriveRemote {
    /// The callback must persist credentials before returning the new access
    /// token for this account. Use [credential_refresher] for relay responses.
    pub fn new(access_token: String, refresher: Option<Refresher>) -> Result<Self> {
        Self::new_with_network(access_token, refresher, default_network_config())
    }

    pub fn new_with_network(
        access_token: String,
        refresher: Option<Refresher>,
        config: impl std::borrow::Borrow<NetworkConfig>,
    ) -> Result<Self> {
        Self::build(
            CloudClient::new(config.borrow())?,
            API.into(),
            UPLOAD.into(),
            access_token,
            refresher,
        )
    }

    #[cfg(test)]
    pub fn loopback(port: u16, access_token: String, refresher: Option<Refresher>) -> Result<Self> {
        Self::build(
            CloudClient::from_builder(
                &NetworkConfig {
                    proxy_mode: super::ProxyMode::Direct,
                    ..Default::default()
                },
                reqwest::blocking::Client::builder(),
            )?,
            format!("http://127.0.0.1:{port}/drive/v3"),
            format!("http://127.0.0.1:{port}/upload/drive/v3"),
            access_token,
            refresher,
        )
    }

    fn build(
        client: CloudClient,
        api: String,
        upload: String,
        access_token: String,
        refresher: Option<Refresher>,
    ) -> Result<Self> {
        ensure!(valid_token(&access_token), "missing Drive access token");
        Ok(Self {
            client,
            api,
            upload,
            access_token: RwLock::new(Arc::new(AccessToken {
                value: access_token,
                refresh_failed: false,
            })),
            refresher,
            root: RwLock::default(),
            pinned_root: None,
            ids: RwLock::default(),
            creating: Box::new(std::array::from_fn(|_| Mutex::new(()))),
        })
    }

    fn send(&self, request: RequestBuilder, idempotent: bool) -> Result<Response> {
        let token = self.access_token.read().map_err(poisoned)?.clone();
        let Some(refresh) = &self.refresher else {
            return checked(
                self.client
                    .send(request.bearer_auth(&token.value), idempotent)?,
            );
        };
        // Clone before attaching authorization so the replay has one header.
        let first = self.client.send(
            request
                .try_clone()
                .context("invalid Drive request")?
                .bearer_auth(&token.value),
            idempotent,
        )?;
        if first.status() != StatusCode::UNAUTHORIZED {
            return checked(first);
        }
        drop(first);
        let fresh = {
            let mut current = self.access_token.write().map_err(poisoned)?;
            // Identity distinguishes refresh generations even if the provider
            // returns the same token value to two successive exchanges.
            if Arc::ptr_eq(&current, &token) {
                let result = refresh().and_then(|next| {
                    ensure!(valid_token(&next), "invalid refreshed Drive access token");
                    Ok(next)
                });
                // Advance the generation on failure too. In-flight requests
                // must not race a second exchange or replay unsaved credentials.
                let value = match result {
                    Ok(value) => value,
                    Err(error) => {
                        *current = Arc::new(AccessToken {
                            value: token.value.clone(),
                            refresh_failed: true,
                        });
                        return Err(error);
                    }
                };
                *current = Arc::new(AccessToken {
                    value,
                    refresh_failed: false,
                });
            }
            ensure!(!current.refresh_failed, "Drive refresh failed");
            current.clone()
        };
        checked(
            self.client
                .send(request.bearer_auth(&fresh.value), idempotent)?,
        )
    }

    fn json<T: DeserializeOwned>(&self, request: RequestBuilder, read: bool) -> Result<T> {
        let bytes = read_cloud_response(self.send(request, read)?, MAX_JSON)?;
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid Drive response"))
    }

    // A rejected page token invalidates the entire partial result. Always
    // restart with a fresh accumulator and never publish a partial listing.
    fn files<T: Default>(
        &self,
        query: &str,
        visit: impl Fn(&mut T, DriveFile) -> Result<()>,
    ) -> Result<T> {
        let mut restarted = false;
        loop {
            let mut result = T::default();
            let mut continuation = false;
            let loaded = visit_pages(
                |token| {
                    continuation = token.is_some();
                    let mut request = self.client.get(format!("{}/files", self.api)).query(&[
                        ("q", query),
                        ("spaces", "drive"),
                        ("pageSize", "1000"),
                        ("fields", "nextPageToken,incompleteSearch,files(id,name,mimeType,trashed,appProperties)"),
                    ]);
                    if let Some(t) = token {
                        request = request.query(&[("pageToken", t)]);
                    }
                    self.json(request, true)
                },
                |file| visit(&mut result, file),
            );
            match loaded {
                Err(e)
                    if continuation
                        && !restarted
                        && e.downcast_ref::<DriveHttpError>()
                            .is_some_and(|e| e.status == 410) =>
                {
                    restarted = true;
                }
                other => {
                    other?;
                    return Ok(result);
                }
            }
        }
    }

    /// Supply a previously confirmed ID for this account and destination.
    /// Verification is deferred until vault access, so probes stay read-only.
    pub fn with_cached_root(mut self, id: String) -> Result<Self> {
        check_id(&id)?;
        *self.root.get_mut().map_err(poisoned)? = DriveRoot::Cached(id);
        self.ids.get_mut().map_err(poisoned)?.clear();
        Ok(self)
    }

    fn verify_root(&self, id: &str) -> Result<RootIdentity> {
        let request = self
            .client
            .get(format!("{}/files/{id}", self.api))
            .query(&[("fields", ROOT_FIELDS)]);
        let file: DriveFile = match self.json(request, true) {
            Err(e) if stale(&e) => return Ok(RootIdentity::Stale),
            result => result?,
        };
        if file.id != id
            || file.name != ROOT
            || file.mime_type.as_deref() != Some(FOLDER)
            || file.trashed != Some(false)
        {
            return Ok(RootIdentity::Stale);
        }
        Ok(
            match file.app_properties.get("powlshawRoot").map(String::as_str) {
                Some("v3") => RootIdentity::Marked,
                None => RootIdentity::Legacy,
                Some(_) => RootIdentity::Stale,
            },
        )
    }

    fn discover_root(&self) -> Result<RootCandidates> {
        let query = format!("name='{ROOT}' and mimeType='{FOLDER}' and trashed=false");
        let search = || {
            self.files(&query, |roots: &mut RootCandidates, file| {
                ensure!(
                    file.name == ROOT
                        && file.mime_type.as_deref().is_none_or(|m| m == FOLDER)
                        && file.trashed != Some(true),
                    "unexpected Drive folder"
                );
                check_id(&file.id)?;
                let candidate = match file.app_properties.get("powlshawRoot").map(String::as_str) {
                    Some("v3") => &mut roots.marked,
                    None => &mut roots.unmarked,
                    Some(_) => return Ok(()), // Another vault version.
                };
                ensure!(
                    candidate.as_ref().is_none_or(|id| *id == file.id),
                    "root_ambiguous"
                );
                *candidate = Some(file.id);
                Ok(())
            })
        };
        let roots = match search() {
            Err(e) if stale(&e) => search()?,
            result => result?,
        };
        Ok(roots)
    }

    fn initialize_root(&self) -> Result<String> {
        let create = || -> Result<DriveFile> {
            self.json(
                self.client
                    .post(format!("{}/files", self.api))
                    .query(&[("fields", ROOT_FIELDS)])
                    .json(&json!({
                        "name": ROOT, "mimeType": FOLDER, "appProperties": {"powlshawRoot": "v3"}
                    })),
                false,
            )
        };
        let folder = match create() {
            Err(error)
                if error
                    .downcast_ref::<DriveHttpError>()
                    .is_some_and(|e| matches!(e.status, 429 | 503)) =>
            {
                let Some(delay) = reconciliation_delay(&error, self.client.config()) else {
                    return Err(error);
                };
                super::sleep_cancellable(delay, super::current_active_control().as_ref())?;
                // Creation may have committed despite the error response.
                // Recheck all pages before considering a second POST.
                let roots = self.discover_root()?;
                if let Some(id) = roots.marked.or(roots.unmarked) {
                    return Ok(id);
                }
                create()?
            }
            result => result?,
        };
        ensure!(
            folder.name == ROOT
                && folder.trashed != Some(true)
                && folder.mime_type.as_deref().is_none_or(|m| m == FOLDER)
                && folder
                    .app_properties
                    .get("powlshawRoot")
                    .is_none_or(|v| v == "v3"),
            "unexpected Drive folder"
        );
        Ok(folder.id)
    }

    /// Bind before sharing this remote with the attempt's transfer workers.
    /// A replacement folder needs a new checkpoint and a fresh grant check.
    pub fn pin_root_folder(&mut self) -> Result<String> {
        let id = self.ensure_root_folder()?;
        self.pinned_root = Some(id.clone());
        Ok(id)
    }

    pub fn ensure_root_folder(&self) -> Result<String> {
        if let DriveRoot::Confirmed(id) = &*self.root.read().map_err(poisoned)? {
            return Ok(id.clone());
        }
        self.resolve_root(None)
    }

    fn resolve_root(&self, stale_parent: Option<&str>) -> Result<String> {
        // Serialize discovery and creation. A concurrent recovery may already
        // have replaced the parent while this request was in flight.
        let mut root = self.root.write().map_err(poisoned)?;
        if let DriveRoot::Confirmed(id) = &*root {
            if stale_parent != Some(id.as_str()) {
                return Ok(id.clone());
            }
            *root = DriveRoot::Cached(id.clone());
            self.ids.write().map_err(poisoned)?.clear();
        }
        // A valid ID alone cannot rule out competing roots. Check uniqueness
        // before accepting a persisted hint, including legacy unmarked roots.
        let previous = match &*root {
            DriveRoot::Cached(id) => Some((id.as_str(), self.verify_root(id)?)),
            _ => None,
        };
        let candidates = self.discover_root()?;
        if let Some((old, identity)) = previous {
            if candidates.marked.as_deref() == Some(old) {
                ensure!(
                    identity == RootIdentity::Marked,
                    "invalid cached Drive root"
                );
            } else if candidates.unmarked.as_deref() == Some(old) {
                ensure!(
                    identity == RootIdentity::Legacy,
                    "invalid cached Drive root"
                );
            } else if identity == RootIdentity::Marked {
                anyhow::bail!("root_ambiguous");
            }
        }
        let id = match candidates.marked.or(candidates.unmarked) {
            Some(id) => id,
            None => {
                // Never turn a lost vault or a failed listing into an empty one.
                ensure!(matches!(*root, DriveRoot::Unknown), "root_missing");
                self.initialize_root()?
            }
        };
        check_id(&id)?;
        ensure!(
            self.pinned_root.as_ref().is_none_or(|pinned| pinned == &id),
            "root_missing"
        );
        *root = DriveRoot::Confirmed(id.clone());
        Ok(id)
    }

    pub fn collection(&self, path: &str) -> Result<()> {
        ensure!(
            path.ends_with('/') && valid_path(path),
            "invalid Drive collection"
        );
        self.ensure_root_folder()?;
        Ok(())
    }

    pub fn test_connection(&self) -> Result<DriveAccountInfo> {
        let started = Instant::now();
        self.probe()
            .map_err(|error| match proxy_failure(started, None, Some(&error)) {
                Some(failure) => failure.into(),
                None => error,
            })
    }

    #[cfg_attr(test, allow(dead_code))]
    pub fn quota(&self) -> Result<serde_json::Value> {
        let v: serde_json::Value = self.json(
            self.client
                .get(format!("{}/about", self.api))
                .query(&[(
                    "fields",
                    "storageQuota(limit,usage,usageInDrive,usageInDriveTrash)",
                )])
                .timeout(self.client.config().quota_timeout()),
            true,
        )?;
        let q = &v["storageQuota"];
        let parse = |k: &str| {
            q[k].as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .or_else(|| q[k].as_u64())
        };
        let used = parse("usage").context("missing storage quota")?;
        let total = parse("limit");
        Ok(
            serde_json::json!({"totalBytes":total,"usedBytes":used,"remainingBytes":total.map(|n|n.saturating_sub(used))}),
        )
    }
    fn probe(&self) -> Result<DriveAccountInfo> {
        let about: About = self.json(
            self.client
                .get(format!("{}/about", self.api))
                .query(&[("fields", "user(emailAddress,displayName)")])
                .timeout(self.client.config().probe_timeout()),
            true,
        )?;
        Ok(about.user)
    }

    fn media(&self, id: &str, key: &str) -> Result<Vec<u8>> {
        let request = self
            .client
            .get(format!("{}/files/{id}", self.api))
            .query(&[("alt", "media")])
            .timeout(self.client.config().chunk_timeout());
        let response = self.send(request, true)?;
        ensure!(
            response.status() == StatusCode::OK,
            "unexpected Drive media HTTP {}",
            response.status()
        );
        read_cloud_response(response, object_limit(key))
    }

    fn objects(&self, key: &str, exact: bool) -> Result<(String, ObjectIds)> {
        let search = |root: &str| {
            let parent = literal(root);
            let mut query = format!("{parent} in parents and trashed=false");
            if exact {
                query = format!(
                    "{parent} in parents and name={} and trashed=false",
                    literal(key)
                );
            } else if ["vault/journals/", "vault/books/", "vault/book-deletions/"]
                .iter()
                .any(|prefix| key.starts_with(*prefix))
            {
                query.push_str(&format!(" and name contains {}", literal(key)));
            }
            self.files(&query, |ids: &mut ObjectIds, file| {
                if exact {
                    ensure!(file.name == key, "cloud conflict");
                } else if !file.name.starts_with(key) || !valid_key(&file.name) {
                    return Ok(());
                }
                ensure!(
                    file.matches_key() && file.trashed != Some(true),
                    "cloud conflict"
                );
                check_id(&file.id)?;
                ids.entry(file.name).or_default().push(file.id);
                Ok(())
            })
        };
        let mut root = self.ensure_root_folder()?;
        let ids = match search(&root) {
            Err(e) if stale(&e) => {
                root = self.resolve_root(Some(&root))?;
                search(&root)?
            }
            result => result?,
        };
        Ok((root, ids))
    }

    // A missing media ID may have been replaced between the search and GET.
    // Only a complete exact-name search may establish absence.
    fn identical_media(&self, key: &str, ids: &[String]) -> Result<Vec<u8>> {
        let (first, others) = ids.split_first().context("missing Drive object")?;
        let bytes = self.media(first, key)?;
        for id in others {
            ensure!(
                *id == *first || self.media(id, key)? == bytes,
                "cloud conflict"
            );
        }
        Ok(bytes)
    }

    fn check_parent(&self, parent: &str) -> Result<std::sync::RwLockReadGuard<'_, DriveRoot>> {
        let root = self.root.read().map_err(poisoned)?;
        ensure!(
            matches!(&*root, DriveRoot::Confirmed(id) if id == parent),
            "Drive root changed"
        );
        Ok(root)
    }

    fn mutation_lock(&self, key: &str) -> &Mutex<()> {
        &self.creating[usize::from(Sha256::digest(key)[0]) % self.creating.len()]
    }

    fn remember(&self, key: &str, id: String) -> Result<()> {
        let mut ids = self.ids.write().map_err(poisoned)?;
        if ids.len() >= MAX_KEYS && !ids.contains_key(key) {
            ids.clear();
        }
        ids.insert(key.to_owned(), id);
        Ok(())
    }

    fn cache_listing(&self, prefix: &str, listing: HashMap<String, String>) -> Result<()> {
        let mut ids = self.ids.write().map_err(poisoned)?;
        // Invalidate stale names in this prefix without scanning unrelated books.
        let stale: Vec<_> = ids
            .range(prefix.to_owned()..)
            .take_while(|(key, _)| key.starts_with(prefix))
            .filter(|(key, _)| !listing.contains_key(*key))
            .map(|(key, _)| key.clone())
            .collect();
        for key in stale {
            ids.remove(&key);
        }
        ids.extend(listing);
        if ids.len() > MAX_KEYS {
            ids.retain(|key, _| key.starts_with(prefix));
        }
        Ok(())
    }

    fn find_by_name(&self, key: &str) -> Result<(String, Option<Vec<u8>>)> {
        let mut retried = false;
        loop {
            let (parent, mut objects) = self.objects(key, true)?;
            let Some(ids) = objects.remove(key) else {
                let _root = self.check_parent(&parent)?;
                self.ids.write().map_err(poisoned)?.remove(key);
                return Ok((parent, None));
            };
            match self.identical_media(key, &ids) {
                Err(e) if stale(&e) && !retried => retried = true,
                result => {
                    let bytes = result?;
                    let _root = self.check_parent(&parent)?;
                    self.remember(key, ids[0].clone())?;
                    return Ok((parent, Some(bytes)));
                }
            }
        }
    }

    fn upload_once(&self, parent: &str, key: &str, body: &[u8]) -> Result<String> {
        let (content_type, bytes) = multipart(parent, key, body);
        let request = self
            .client
            .post(format!("{}/files", self.upload))
            .query(&[("uploadType", "multipart"), ("fields", "id,name")])
            .header(CONTENT_TYPE, content_type)
            .body(bytes)
            .timeout(self.client.config().chunk_timeout());
        let response = self.send(request, false)?;
        // A successful status with a lost or malformed receipt is ambiguous too.
        let receipt = optional_body(read_cloud_response(response, MAX_JSON))?
            .and_then(|data| serde_json::from_slice::<DriveFile>(&data).ok())
            .filter(|file| file.name == key && check_id(&file.id).is_ok());
        receipt
            .map(|file| file.id)
            .ok_or_else(|| AmbiguousUpload.into())
    }
}

impl GoogleDrive for GoogleDriveRemote {
    fn drive_file_root(&self) -> &str {
        ROOT
    }
}

impl Cloud for GoogleDriveRemote {
    fn collection(&self, path: &str) -> Result<()> {
        GoogleDriveRemote::collection(self, path)
    }
    fn delete(&self, key: &str) -> Result<()> {
        ensure!(valid_key(key), "invalid Drive key");
        let _guard = self.mutation_lock(key).lock().map_err(poisoned)?;
        let mut retried = false;
        loop {
            let (parent, mut objects) = self.objects(key, true)?;
            self.ids.write().map_err(poisoned)?.remove(key);
            let Some(ids) = objects.remove(key) else {
                return Ok(());
            };
            // Finish pagination and compare *all* copies before the first DELETE.
            let remove = || -> Result<()> {
                if ids.len() > 1 {
                    self.identical_media(key, &ids)?;
                }
                let _root = self.check_parent(&parent)?;
                for id in &ids {
                    let request = self.client.delete(format!("{}/files/{id}", self.api));
                    match self.send(request, true) {
                        Err(e)
                            if e.downcast_ref::<DriveHttpError>()
                                .is_some_and(|e| e.status == 404) => {}
                        result => {
                            result?;
                        }
                    }
                }
                Ok(())
            };
            match remove() {
                Err(e) if stale(&e) && !retried => retried = true,
                result => return result,
            }
        }
    }

    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        ensure!(valid_path(prefix), "invalid Drive prefix");
        let (parent, objects) = self.objects(prefix, false)?;
        let mut ids = HashMap::with_capacity(objects.len());
        for (key, copies) in objects {
            if copies.len() > 1 {
                match self.identical_media(&key, &copies) {
                    Err(e) if stale(&e) => {
                        let (root, mut live) = self.objects(&key, true)?;
                        ensure!(root == parent, "Drive root changed");
                        let Some(current) = live.remove(&key) else {
                            continue;
                        };
                        self.identical_media(&key, &current)?;
                        ids.insert(key, current[0].clone());
                        continue;
                    }
                    result => {
                        result?;
                    }
                }
            }
            ids.insert(key, copies[0].clone());
        }
        let mut keys: Vec<_> = ids.keys().cloned().collect();
        if prefix.starts_with("vault/journals/") {
            keys.sort_unstable_by(|a, b| journal_order(a).cmp(&journal_order(b)));
        } else {
            keys.sort_unstable();
        }
        let _root = self.check_parent(&parent)?;
        self.cache_listing(prefix, ids)?;
        Ok(keys)
    }

    fn get(&self, key: &str) -> Result<Vec<u8>> {
        ensure!(valid_key(key), "invalid Drive key");
        let cached = self.ids.read().map_err(poisoned)?.get(key).cloned();
        if let Some(id) = cached {
            match self.media(&id, key) {
                Err(e) if stale(&e) => {
                    self.ids.write().map_err(poisoned)?.remove(key);
                }
                result => return result,
            }
        }
        self.find_by_name(key)?
            .1
            .ok_or_else(|| CloudObjectMissing.into())
    }

    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!(valid_key(key), "invalid Drive key");
        ensure!(body.len() <= object_limit(key), "Drive segment too large");
        let _guard = self.mutation_lock(key).lock().map_err(poisoned)?;
        let (mut parent, existing) = self.find_by_name(key)?;
        if let Some(bytes) = existing {
            ensure!(bytes == body, "cloud conflict");
            return Ok(());
        }
        let mut retried = false;
        loop {
            let upload = {
                let _root = self.check_parent(&parent)?;
                self.upload_once(&parent, key, body)
            };
            let error = match upload {
                Ok(id) => {
                    let _root = self.check_parent(&parent)?;
                    return self.remember(key, id);
                }
                Err(error) => error,
            };
            let Some(delay) = reconciliation_delay(&error, self.client.config()) else {
                return Err(error);
            };
            super::sleep_cancellable(delay, super::current_active_control().as_ref())?;
            if stale(&error) {
                self.resolve_root(Some(&parent))?;
            }
            // Even after the last attempt, a lost reply may mean a committed
            // write. Never issue another create without a complete live search.
            let (root, existing) = self.find_by_name(key)?;
            if let Some(bytes) = existing {
                ensure!(bytes == body, "cloud conflict");
                return Ok(());
            }
            if retried {
                return Err(error);
            }
            parent = root;
            retried = true;
        }
    }
}

#[test]
fn completed_listings_replace_only_their_own_prefix() -> Result<()> {
    let drive = GoogleDriveRemote::loopback(0, "<REDACTED>".into(), None)?;
    drive.remember("vault/journals/a", "keep".into())?;
    drive.remember("vault/books/a/0", "gone".into())?;
    drive.cache_listing(
        "vault/books/a/",
        HashMap::from([("vault/books/a/1".into(), "current".into())]),
    )?;
    let ids = drive.ids.read().map_err(poisoned)?;
    assert_eq!(ids.len(), 2);
    assert_eq!(ids["vault/journals/a"], "keep");
    assert_eq!(ids["vault/books/a/1"], "current");
    Ok(())
}
