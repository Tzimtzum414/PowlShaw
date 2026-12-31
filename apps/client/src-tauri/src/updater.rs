//! Release discovery, download and installer handoff for the personal partition.
use crate::{
    commands::{self, Client},
    native,
    remote::{self, ApiError},
};
use anyhow::{Result, ensure};
use ps_db::Partition;
use reqwest::{Url, blocking, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    net::{IpAddr, ToSocketAddrs},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

const DOWNLOAD_ROOT: &str = "/api/app/download/";
const GITHUB_ROOT: &str = "/Tzimtzum414/PowlShaw/releases/download/app-v";
const MAX_BYTES: u64 = 128 * 1024 * 1024;
const PREFS_KEY: &str = "app_update_prefs";

pub fn update_asset_platform() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(target_os = "ios")]
    {
        "ios"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "macos-arm64"
    }
    #[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
    {
        "macos-x64"
    }
    #[cfg(target_os = "linux")]
    {
        "linux"
    }
}

fn version_parts(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.split('.');
    let mut result = [0; 3];
    for n in &mut result {
        let part = parts.next()?;
        if (part.len() > 1 && part.starts_with('0')) || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *n = part.parse().ok()?;
        if *n > 9_007_199_254_740_991 {
            return None;
        }
    }
    parts.next().is_none().then_some(result)
}

fn valid_sha256(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub(crate) fn safe_file_name(name: &str) -> bool {
    safe_asset_name(name) && !name.ends_with(".ipa")
}

fn safe_asset_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        && matches!(ext, "apk" | "ipa" | "exe" | "zip" | "deb")
}

pub(crate) fn public_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => {
            !(v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_documentation()
                || v4.octets()[0] == 0
                || v4.octets()[0] >= 240
                || matches!(v4.octets(), [100, 64..=127, ..]))
        }
        IpAddr::V6(v6) => {
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !v6.is_unique_local()
                && !v6.is_unicast_link_local()
        }
    }
}

pub(crate) fn public_https(url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(ip) => public_ip(ip),
        Err(_) => {
            host.contains('.')
                && !host.ends_with(['.', '-'])
                && !host.ends_with(".localhost")
                && !host.ends_with(".local")
        }
    }
}

fn https_url(s: &str) -> Option<Url> {
    if !s.starts_with("https://") || s.contains('\\') || s.chars().any(char::is_whitespace) {
        return None;
    }
    Url::parse(s).ok().filter(public_https)
}

fn initial_url(raw: &str, origin: &str) -> Option<Url> {
    let url = https_url(raw)?;
    if url.fragment().is_some() || url.path().contains('%') || raw.contains("/../") {
        return None;
    }
    let api = url
        .path()
        .strip_prefix(DOWNLOAD_ROOT)
        .is_some_and(|p| !p.is_empty() && !p.starts_with('/'))
        && https_url(origin).is_some_and(|base| url.origin() == base.origin());
    let github = url.host_str() == Some("github.com")
        && url.port().is_none()
        && url
            .path()
            .strip_prefix(GITHUB_ROOT)
            .and_then(|s| s.split_once('/'))
            .is_some_and(|(version, name)| {
                version_parts(version).is_some() && safe_asset_name(name)
            });
    (api || github).then_some(url)
}

fn redirect_allowed(url: &Url, origin: Option<&Url>, previous_count: usize) -> bool {
    // Reqwest counts the initial URL in the history of the first redirect.
    if previous_count > 5 || !public_https(url) {
        return false;
    }
    if origin.is_some_and(|api| api.origin() == url.origin()) {
        return true;
    }
    url.port().is_none() && url.host_str().is_some_and(redirect_host_allowed)
}

fn redirect_host_allowed(host: &str) -> bool {
    matches!(
        host,
        "powlshaw.com"
            | "www.powlshaw.com"
            | "github.com"
            | "release-assets.githubusercontent.com"
            | "objects.githubusercontent.com"
    ) || host
        .strip_suffix(".r2.cloudflarestorage.com")
        .is_some_and(|prefix| prefix.split('.').all(|label| !label.is_empty()))
}

// Check the addresses actually handed to the connector, including on redirects.
struct PublicDns;

impl reqwest::dns::Resolve for PublicDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses = (name.as_str(), 0)
                .to_socket_addrs()?
                .filter(|a| public_ip(a.ip()));
            Ok(Box::new(addresses) as reqwest::dns::Addrs)
        })
    }
}

fn resolve_asset(value: &V, origin: &str) -> Option<String> {
    let raw = value.as_str()?;
    let url = if raw.starts_with(DOWNLOAD_ROOT) {
        format!("{}{raw}", origin.trim_end_matches('/'))
    } else {
        raw.to_owned()
    };
    initial_url(&url, origin).map(|_| url)
}

fn platform_extension(platform: &str) -> Option<&'static str> {
    match platform {
        "android" => Some(".apk"),
        "ios" => Some(".ipa"),
        "windows" => Some(".exe"),
        "macos-arm64" | "macos-x64" => Some(".zip"),
        "linux" => Some(".deb"),
        _ => None,
    }
}

fn matches_asset(url: &Url, version: &str, platform: &str) -> bool {
    let Some(ext) = platform_extension(platform) else {
        return false;
    };
    if url.query().is_some() {
        return false;
    }
    let path = url.path();
    path == format!("{DOWNLOAD_ROOT}app-v{version}/{platform}")
        || (path.starts_with(&format!("{GITHUB_ROOT}{version}/"))
            && if platform.starts_with("macos-") {
                path.ends_with(&format!("-{platform}.zip"))
            } else {
                path.ends_with(ext)
            })
}

pub fn parse_update_info(payload: &V, current: &str, origin: &str) -> V {
    parse_for_platform(payload, current, origin, update_asset_platform())
}

fn parse_for_platform(p: &V, current: &str, origin: &str, platform: &str) -> V {
    let latest = p["latestVersion"].as_str().unwrap_or_default();
    let fallback = p["source"] == "fallback";
    let release_root = "https://github.com/Tzimtzum414/PowlShaw/releases";
    let trusted_page = p["releaseUrl"].as_str().is_some_and(|url| {
        url == release_root
            || url == format!("{release_root}/latest")
            || url == format!("{release_root}/tag/app-v{latest}")
            || url == "https://powlshaw.com/app"
    });
    let versions = version_parts(latest).zip(version_parts(current));
    let asset = &p["platformAssets"][platform];
    let sha = &asset["sha256"];
    let valid = p["unavailable"] != true
        && p["status"] != "unavailable"
        && (matches!(p["source"].as_str(), Some("github" | "atom")) || fallback && trusted_page)
        && versions.is_some()
        && p["tagName"] == format!("app-v{latest}")
        && p["title"].as_str().is_some_and(|s| !s.trim().is_empty())
        && p["releaseUrl"].as_str().and_then(https_url).is_some()
        && (p["publishedAt"].is_null() || p["publishedAt"].is_string())
        && p["notesSummary"]
            .as_array()
            .is_some_and(|notes| notes.iter().all(V::is_string))
        && (sha.is_null() || sha.as_str().is_some_and(valid_sha256));

    let mut info = json!({
        "status": "unavailable", "currentVersion": current, "latestVersion": "",
        "hasUpdate": false, "isFallback": false, "tagName": "", "title": "", "notesSummary": [],
        "publishedAt": null, "downloadUrl": null, "releaseUrl": null,
        "platform": platform, "fileName": null, "byteSize": null, "sha256": null,
        "canInAppDownload": false, "canDirectInstall": matches!(platform, "windows" | "android"),
    });
    if !valid {
        return info;
    }

    info["isFallback"] = json!(fallback);
    let extension = platform_extension(platform).unwrap_or_default();
    let platform_url = |value: &V| {
        resolve_asset(value, origin).filter(|raw| {
            let Some(url) = initial_url(raw, origin) else {
                return false;
            };
            matches_asset(&url, latest, platform)
        })
    };
    let mut download = platform_url(&asset["directUrl"]).or_else(|| platform_url(&asset["url"]));
    let mut size = asset["byteSize"].as_u64();
    if let Some((direct, url, bytes)) = match platform {
        "android" => Some((
            "directAndroidApkUrl",
            "androidApkUrl",
            "androidApkSizeBytes",
        )),
        "ios" => Some(("directIosIpaUrl", "iosIpaUrl", "iosIpaSizeBytes")),
        _ => None,
    } {
        download = download
            .or_else(|| platform_url(&p[direct]))
            .or_else(|| platform_url(&p[url]));
        size = size.or_else(|| p[bytes].as_u64());
    }
    let has_update = versions.is_some_and(|(new, old)| new > old);
    info["status"] = json!(if has_update { "available" } else { "current" });
    info["hasUpdate"] = json!(has_update);
    for key in [
        "latestVersion",
        "tagName",
        "title",
        "notesSummary",
        "releaseUrl",
    ] {
        info[key] = p[key].clone();
    }
    info["publishedAt"] = json!(p["publishedAt"].as_str());
    let file_name = asset["fileName"]
        .as_str()
        .filter(|s| safe_asset_name(s) && s.ends_with(extension))
        .or_else(|| {
            download
                .as_deref()?
                .rsplit('/')
                .next()
                .filter(|s| safe_asset_name(s))
        });
    info["fileName"] = json!(file_name);
    info["byteSize"] = json!(size);
    info["sha256"] = sha.clone();
    info["canInAppDownload"] = json!(
        download.is_some()
            && sha.as_str().is_some_and(valid_sha256)
            && platform != "ios"
            && size.is_none_or(|bytes| (1..=MAX_BYTES).contains(&bytes))
    );
    info["downloadUrl"] = json!(download);
    info
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct UpdatePrefs {
    pub auto_check_on_launch: bool,
    pub auto_update_enabled: bool,
    pub check_interval_hours: u32,
    pub last_checked_at_ms: i64,
    pub last_attempt_at_ms: i64,
    pub last_success_at_ms: i64,
    last_checked_version: Option<String>,
    pub consecutive_failures: u32,
    pub last_error_code: Option<String>,
    pub next_retry_at_ms: i64,
    pub ignored_version: Option<String>,
    pub last_downloaded_version: Option<String>,
    pub last_downloaded_file_name: Option<String>,
    pub last_downloaded_path: Option<String>,
    pub last_downloaded_sha256: Option<String>,
}

impl Default for UpdatePrefs {
    fn default() -> Self {
        Self {
            auto_check_on_launch: true,
            auto_update_enabled: false,
            check_interval_hours: 6,
            last_checked_at_ms: 0,
            last_attempt_at_ms: 0,
            last_success_at_ms: 0,
            last_checked_version: None,
            consecutive_failures: 0,
            last_error_code: None,
            next_retry_at_ms: 0,
            ignored_version: None,
            last_downloaded_version: None,
            last_downloaded_file_name: None,
            last_downloaded_path: None,
            last_downloaded_sha256: None,
        }
    }
}

impl UpdatePrefs {
    pub(crate) fn load(partition: &Partition) -> Result<Self> {
        let mut prefs: Self =
            serde_json::from_value(commands::get(partition, PREFS_KEY, json!({}))?)?;
        prefs.check_interval_hours = prefs.check_interval_hours.clamp(1, 168);
        Ok(prefs)
    }

    fn save(&self, partition: &Partition) -> Result<V> {
        let value = serde_json::to_value(self)?;
        commands::set(partition, PREFS_KEY, &value)?;
        Ok(value)
    }

    // Only the downloader writes the path and its matching integrity record.
    fn merge(&mut self, patch: &V) {
        if let Some(check) = patch["autoCheckOnLaunch"].as_bool() {
            self.auto_check_on_launch = check;
        }
        if let Some(enabled) = patch["autoUpdateEnabled"].as_bool() {
            self.auto_update_enabled = enabled;
        }
        if let Some(hours) = patch["checkIntervalHours"].as_i64() {
            self.check_interval_hours = hours.clamp(1, 168) as u32;
        }
        if let Some(ms) = patch["lastCheckedAtMs"].as_i64() {
            self.last_checked_at_ms = self.last_checked_at_ms.max(ms);
        }
        let attempt = patch["lastAttemptAtMs"].as_i64();
        let stale = attempt.is_some_and(|ms| ms < self.last_attempt_at_ms);
        if let Some(ms) = attempt {
            self.last_attempt_at_ms = self.last_attempt_at_ms.max(ms);
        }
        if let Some(ms) = patch["lastSuccessAtMs"]
            .as_i64()
            .filter(|&ms| ms >= self.last_success_at_ms)
        {
            self.last_success_at_ms = ms;
            self.last_attempt_at_ms = self.last_attempt_at_ms.max(ms);
            if ms == self.last_attempt_at_ms {
                self.last_checked_at_ms = self.last_checked_at_ms.max(ms);
                self.last_checked_version = Some(env!("CARGO_PKG_VERSION").to_owned());
                self.consecutive_failures = 0;
                self.last_error_code = None;
                self.next_retry_at_ms = 0;
            }
        }
        // Ignore stale retry state, but always process independent user choices.
        if !stale {
            if let Some(n) = patch["consecutiveFailures"].as_u64() {
                self.consecutive_failures = n.min(u32::MAX as u64) as u32;
            }
            match patch.get("lastErrorCode") {
                Some(V::Null) => self.last_error_code = None,
                Some(V::String(code)) => {
                    self.last_error_code =
                        Some(crate::safe_api_code(code).unwrap_or_else(|| "update_failed".into()));
                    if patch.get("consecutiveFailures").is_none() {
                        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                    }
                }
                _ => {}
            }
            let minutes = match self.consecutive_failures {
                0 => 0,
                1 => 5,
                2 => 30,
                _ => 120,
            };
            if minutes == 0 {
                self.next_retry_at_ms = 0;
            } else if patch.get("lastErrorCode").is_some()
                || patch.get("consecutiveFailures").is_some()
                || patch.get("nextRetryAtMs").is_some()
            {
                self.next_retry_at_ms = patch["nextRetryAtMs"]
                    .as_i64()
                    .filter(|&ms| ms > self.last_attempt_at_ms)
                    .unwrap_or_else(|| self.last_attempt_at_ms.saturating_add(minutes * 60_000));
            }
        }
        match patch.get("ignoredVersion") {
            Some(V::Null) => self.ignored_version = None,
            Some(V::String(s)) if version_parts(s).is_some() => {
                self.ignored_version = Some(s.clone())
            }
            _ => {}
        }
    }

    fn refresh(&mut self, dir: &Path) {
        if self
            .last_downloaded_path
            .as_deref()
            .is_none_or(|path| confined_path(dir, Path::new(path)).is_err())
        {
            self.last_downloaded_path = None;
            self.last_downloaded_version = None;
            self.last_downloaded_file_name = None;
            self.last_downloaded_sha256 = None;
        }
    }
}

fn check_cache_dir(dir: &Path) -> Result<()> {
    ensure!(
        dir.symlink_metadata().is_ok_and(|m| m.is_dir()),
        ApiError("invalid_update_path".into())
    );
    Ok(())
}

fn confined_path(dir: &Path, path: &Path) -> Result<PathBuf> {
    check_cache_dir(dir)?;
    let invalid = || ApiError("invalid_update_path".into());
    ensure!(
        path.file_name()
            .and_then(|s| s.to_str())
            .is_some_and(safe_file_name)
            && !path
                .components()
                .any(|part| part == std::path::Component::ParentDir)
            && path.symlink_metadata().is_ok_and(|m| m.is_file()),
        invalid()
    );
    let dir = dir.canonicalize().map_err(|_| invalid())?;
    let canonical = path.canonicalize().map_err(|_| invalid())?;
    ensure!(
        canonical.parent() == Some(dir.as_path()) && canonical.is_file(),
        invalid()
    );
    Ok(canonical)
}

static ACTIVE_DOWNLOAD: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();

pub(crate) fn downloading() -> bool {
    active_download().is_some()
}
fn active_download() -> std::sync::MutexGuard<'static, Option<Arc<AtomicBool>>> {
    ACTIVE_DOWNLOAD
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

struct DownloadGuard(Arc<AtomicBool>);

impl DownloadGuard {
    fn begin() -> Result<Self> {
        let mut active = active_download();
        ensure!(active.is_none(), ApiError("update_in_progress".into()));
        let flag = Arc::new(AtomicBool::new(false));
        *active = Some(flag.clone());
        Ok(Self(flag))
    }

    fn check(&self) -> Result<()> {
        ensure!(
            !self.0.load(Ordering::Acquire),
            ApiError("update_cancelled".into())
        );
        Ok(())
    }

    // Serialize the final cancellation check with the start of the atomic commit.
    fn finish(self) -> Result<()> {
        let mut active = active_download();
        self.check()?;
        *active = None;
        Ok(())
    }
}

impl Drop for DownloadGuard {
    fn drop(&mut self) {
        let mut active = active_download();
        if active
            .as_ref()
            .is_some_and(|flag| Arc::ptr_eq(flag, &self.0))
        {
            *active = None;
        }
    }
}

pub fn cancel_active() -> Result<V> {
    let active = active_download();
    if let Some(flag) = active.as_ref() {
        flag.store(true, Ordering::Release);
    }
    Ok(json!({ "cancelled": active.is_some() }))
}

fn valid_magic(name: &str, header: &[u8]) -> bool {
    match name.rsplit_once('.').map(|(_, ext)| ext) {
        Some("exe") => header.starts_with(b"MZ"),
        Some("apk" | "zip") => header.starts_with(b"PK\x03\x04"),
        Some("deb") => header.starts_with(b"!<arch>\n"),
        _ => false,
    }
}

fn check_size(size: u64, expected: Option<u64>) -> Result<()> {
    ensure!(size <= MAX_BYTES, ApiError("update_too_large".into()));
    ensure!(
        expected.is_none_or(|limit| size <= limit),
        ApiError("size_mismatch".into())
    );
    Ok(())
}

// The same bounded pass verifies both network responses and cached installers.
fn stream_verified(
    mut source: impl Read,
    mut dest: impl Write,
    file_name: &str,
    expected_size: Option<u64>,
    expected_sha: Option<&str>,
    mut progress: impl FnMut(u64, bool) -> Result<()>,
) -> Result<(u64, String)> {
    let mut hash = Sha256::new();
    let mut header = [0; 8];
    let mut size = 0_u64;
    let mut buf = [0; 64 * 1024];
    loop {
        progress(size, false)?;
        let n = match source.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(ApiError("update_read_failed".into()).into()),
        };
        check_size(size + n as u64, expected_size)?;
        if size < header.len() as u64 {
            let offset = size as usize;
            let len = n.min(header.len() - offset);
            header[offset..offset + len].copy_from_slice(&buf[..len]);
        }
        hash.update(&buf[..n]);
        dest.write_all(&buf[..n])
            .map_err(|_| ApiError("update_write_failed".into()))?;
        size += n as u64;
    }
    progress(size, true)?;
    ensure!(
        expected_size.is_none_or(|n| n == size),
        ApiError("size_mismatch".into())
    );
    let sha = format!("{:x}", hash.finalize());
    ensure!(
        expected_sha.is_none_or(|expected| expected == sha),
        ApiError("checksum_mismatch".into())
    );
    ensure!(
        valid_magic(file_name, &header[..header.len().min(size as usize)]),
        ApiError("invalid_installer".into())
    );
    Ok((size, sha))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadInput<'a> {
    download_url: &'a str,
    version: &'a str,
    file_name: &'a str,
    sha256: Option<&'a str>,
    byte_size: Option<u64>,
}

impl DownloadInput<'_> {
    fn validate(&self, origin: &str) -> Result<Url> {
        ensure!(
            version_parts(self.version).is_some(),
            ApiError("invalid_version".into())
        );
        ensure!(
            safe_file_name(self.file_name),
            ApiError("invalid_file_name".into())
        );
        ensure!(
            self.sha256.is_none_or(valid_sha256),
            ApiError("invalid_checksum".into())
        );
        if let Some(size) = self.byte_size {
            check_size(size, None)?;
        }
        initial_url(self.download_url, origin)
            .ok_or_else(|| ApiError("invalid_download_url".into()).into())
    }

    fn platform_url(&self, origin: &str, platform: &str) -> Result<Url> {
        let url = self.validate(origin)?;
        ensure!(
            platform != "ios"
                && self.byte_size != Some(0)
                && matches_asset(&url, self.version, platform)
                && platform_extension(platform).is_some_and(|ext| self.file_name.ends_with(ext)),
            ApiError("invalid_download_url".into())
        );
        Ok(url)
    }
}

struct Progress<'a> {
    app: &'a AppHandle,
    input: DownloadInput<'a>,
    started: Instant,
    downloaded: u64,
    total: Option<u64>,
}

impl Progress<'_> {
    fn emit(&self, phase: &str, saved: Option<&str>, code: Option<&str>) {
        let elapsed = self.started.elapsed().as_secs_f64().max(0.001);
        let _ = self.app.emit(
            "ps-app-update-progress",
            json!({
                "phase": phase, "version": self.input.version,
                "downloadedBytes": self.downloaded, "totalBytes": self.total,
                "bytesPerSec": (self.downloaded as f64 / elapsed) as u64,
                "sha256Verified": saved.is_some() && self.input.sha256.is_some(),
                "fileName": self.input.file_name, "savedPath": saved, "errorCode": code,
            }),
        );
    }
}

fn redirect_policy(origin: &str, metadata: bool) -> Policy {
    let origin = https_url(origin);
    Policy::custom(move |attempt| {
        let url = attempt.url();
        // Only a pinned asset may redirect to third-party storage.
        let metadata_host = origin
            .as_ref()
            .is_some_and(|base| base.origin() == url.origin())
            || matches!(
                url.host_str(),
                Some("powlshaw.com" | "www.powlshaw.com" | "github.com")
            );
        if (metadata && !metadata_host)
            || !redirect_allowed(url, origin.as_ref(), attempt.previous().len())
        {
            attempt.error("update_redirect_denied")
        } else {
            attempt.follow()
        }
    })
}

pub(crate) fn version_redirect_policy(origin: &str) -> Policy {
    redirect_policy(origin, true)
}

fn request_download(url: Url, origin: &str) -> Result<blocking::Response> {
    let policy = redirect_policy(origin, false);
    let cfg = crate::sync::management::updater_config();
    let uses_proxy = match cfg.proxy_mode {
        ps_sync_byos::ProxyMode::Custom => true,
        ps_sync_byos::ProxyMode::Direct => false,
        ps_sync_byos::ProxyMode::System => {
            let snap = ps_sync_byos::current_system_network_snapshot();
            ps_sync_byos::effective_system_proxy(&snap).is_some()
        }
    };
    let mut builder =
        ps_sync_byos::apply_network_config(blocking::Client::builder().https_only(true), &cfg)?;
    // Only attach PublicDns on direct connections; PublicDns rejects local 127.0.0.1 proxies
    // and would resolve github.com via locally poisoned ISP DNS when proxied.
    if !uses_proxy {
        builder = builder.dns_resolver(Arc::new(PublicDns));
    }
    let client = builder
        .no_gzip()
        .redirect(policy)
        .timeout(Duration::from_secs(if cfg.weak_network_mode {
            900
        } else {
            600
        }))
        .build()
        .map_err(|_| ApiError("update_client_failed".into()))?;
    let response = client
        .get(url)
        .send()
        .map_err(|_| ApiError("update_download_failed".into()))?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        ApiError("update_download_failed".into())
    );
    Ok(response)
}

fn remove_old_installers(dir: &Path, saved: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path != saved
            && entry.file_type().is_ok_and(|kind| kind.is_file())
            && entry.file_name().to_str().is_some_and(safe_file_name)
        {
            let _ = fs::remove_file(path);
        }
    }
}

fn download(c: &Client, progress: &mut Progress<'_>) -> Result<V> {
    let origin = remote::get_api_origin(c)?;
    let url = progress
        .input
        .platform_url(&origin, update_asset_platform())?;
    ensure!(
        progress.input.sha256.is_some(),
        ApiError("invalid_checksum".into())
    );
    let guard = DownloadGuard::begin()?;
    progress.emit("start", None, None);
    let dir = native::updates_cache_dir(progress.app, &c.personal.dir)?;
    fs::create_dir_all(&dir)?;
    check_cache_dir(&dir)?;
    guard.check()?;
    let response = request_download(url, &origin);
    guard.check()?;
    let response = response?;
    if let Some(len) = response.content_length() {
        check_size(len, None)?;
        ensure!(
            progress.total.is_none_or(|n| n == len),
            ApiError("size_mismatch".into())
        );
        progress.total = Some(len);
    }
    let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
    let mut last_emit = Instant::now();
    let streamed = stream_verified(
        response,
        &mut temp,
        progress.input.file_name,
        progress.total,
        progress.input.sha256,
        |downloaded, verifying| {
            progress.downloaded = downloaded;
            guard.check()?;
            if verifying {
                progress.emit("verifying", None, None);
            } else if last_emit.elapsed() >= Duration::from_millis(150) {
                progress.emit("downloading", None, None);
                last_emit = Instant::now();
            }
            Ok(())
        },
    );
    // Cancellation requested while a blocking read failed still wins.
    guard.check()?;
    let (size, sha) = streamed?;
    let input = &progress.input;
    let saved = dir.join(input.file_name);
    let path = saved
        .to_str()
        .ok_or_else(|| ApiError("invalid_update_path".into()))?;
    temp.as_file().sync_all()?;
    guard.finish()?;
    temp.persist(&saved)
        .map_err(|_| ApiError("update_save_failed".into()))?;
    // A slow transfer must not overwrite newer check timestamps or user choices.
    let mut prefs = UpdatePrefs::load(&c.personal)?;
    prefs.last_downloaded_version = Some(input.version.to_owned());
    prefs.last_downloaded_file_name = Some(input.file_name.to_owned());
    prefs.last_downloaded_path = Some(path.to_owned());
    prefs.last_downloaded_sha256 = Some(sha.clone());
    prefs.save(&c.personal)?;
    remove_old_installers(&dir, &saved);
    progress.emit("ready", Some(path), None);
    Ok(json!({
        "downloaded": true, "version": input.version, "fileName": input.file_name,
        "savedPath": path, "byteSize": size, "sha256": sha, "sha256Verified": input.sha256.is_some(),
    }))
}

fn download_update(c: &Client, args: &V, app: &AppHandle) -> Result<V> {
    let input = DownloadInput::deserialize(&args["input"])
        .map_err(|_| ApiError("invalid_update_input".into()))?;
    let mut progress = Progress {
        app,
        total: input.byte_size,
        input,
        started: Instant::now(),
        downloaded: 0,
    };
    let result = download(c, &mut progress);
    if let Err(error) = &result {
        let code: &str = error
            .downcast_ref::<ApiError>()
            .map_or("update_failed", |e| &e.0);
        let phase = if code == "update_cancelled" {
            "cancelled"
        } else {
            "error"
        };
        progress.emit(phase, None, Some(code));
    }
    result
}

fn verified_installer(dir: &Path, prefs: &UpdatePrefs, saved: Option<&str>) -> Result<PathBuf> {
    let previous = prefs.last_downloaded_path.as_deref();
    let path = saved
        .or(previous)
        .ok_or_else(|| ApiError("missing_installer".into()))?;
    let canonical = confined_path(dir, Path::new(path))?;
    let name = canonical
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ApiError("invalid_file_name".into()))?;
    let same_file = previous == Some(path)
        || previous
            .and_then(|s| Path::new(s).canonicalize().ok())
            .as_ref()
            == Some(&canonical);
    let expected = prefs
        .last_downloaded_sha256
        .as_deref()
        .filter(|sha| same_file && valid_sha256(sha))
        .ok_or_else(|| ApiError("invalid_update_path".into()))?;
    stream_verified(
        File::open(&canonical)?,
        io::sink(),
        name,
        None,
        Some(expected),
        |_, _| Ok(()),
    )?;
    Ok(canonical)
}

pub fn execute(c: &mut Client, name: &str, args: &V, app: &AppHandle) -> Result<V> {
    match name {
        "app_get_update_prefs" => {
            let mut prefs = UpdatePrefs::load(&c.personal)?;
            let dir = native::updates_cache_dir(app, &c.personal.dir)?;
            let original = prefs.clone();
            prefs.refresh(&dir);
            if original != prefs {
                prefs.save(&c.personal)?;
            }
            let mut value = serde_json::to_value(&prefs)?;
            value["versionChanged"] =
                json!(prefs.last_checked_version.as_deref() != Some(env!("CARGO_PKG_VERSION")));
            Ok(value)
        }
        "app_save_update_prefs" => {
            let mut prefs = UpdatePrefs::load(&c.personal)?;
            prefs.merge(&args["prefs"]);
            prefs.save(&c.personal)
        }
        "app_download_update" => download_update(c, args, app),
        "app_install_update" => {
            let prefs = UpdatePrefs::load(&c.personal)?;
            let dir = native::updates_cache_dir(app, &c.personal.dir)?;
            let canonical = verified_installer(&dir, &prefs, args["savedPath"].as_str())?;
            native::open_local_installer(app, &canonical)
        }
        _ => Err(ApiError("unknown_command".into()).into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "https://updates.example";
    const GITHUB: &str =
        "https://github.com/Tzimtzum414/PowlShaw/releases/download/app-v3.3.0/app.apk";

    fn release() -> V {
        json!({
            "source": "github", "latestVersion": "3.3.0", "tagName": "app-v3.3.0",
            "title": "Release", "notesSummary": ["Update"],
            "releaseUrl": "https://github.com/Tzimtzum414/PowlShaw/releases/tag/app-v3.3.0",
            "publishedAt": null, "platformAssets": {},
        })
    }

    #[test]
    fn selects_platform_asset_and_capabilities() {
        let mut p = release();
        p["directAndroidApkUrl"] = json!("/api/app/download/legacy");
        for (platform, name) in [
            ("android", "app.apk"),
            ("ios", "app.ipa"),
            ("windows", "app.exe"),
            ("macos-arm64", "arm.zip"),
            ("macos-x64", "x64.zip"),
            ("linux", "app.deb"),
        ] {
            let route = format!("/api/app/download/app-v3.3.0/{platform}");
            p["platformAssets"][platform] = json!({
                "directUrl": route, "url": GITHUB, "fileName": name, "byteSize": 42,
                "sha256": "ac".repeat(32),
            });
            let v = parse_for_platform(&p, "3.2.9", &format!("{ORIGIN}/"), platform);
            assert_eq!(v["status"], "available");
            assert_eq!(v["platform"], platform);
            assert_eq!(v["hasUpdate"], true);
            assert_eq!(v["downloadUrl"], format!("{ORIGIN}{route}"));
            assert_eq!(v["fileName"], name);
            assert_eq!(v["byteSize"], 42);
            assert_eq!(v["sha256"], "ac".repeat(32));
            assert_eq!(v["canInAppDownload"], platform != "ios");
            assert_eq!(
                v["canDirectInstall"],
                matches!(platform, "windows" | "android")
            );
        }
        let v = parse_update_info(&p, "3.10.0", ORIGIN);
        assert_eq!(v["platform"], update_asset_platform());
        assert_eq!(v["hasUpdate"], false);
        assert_eq!(parse_update_info(&p, "3.3.0", ORIGIN)["hasUpdate"], false);
    }

    #[test]
    fn supports_atom_and_legacy_mobile_assets_only_on_mobile() {
        let mut p = release();
        p["source"] = json!("atom");
        p["androidApkUrl"] = json!(GITHUB);
        p["androidApkSizeBytes"] = json!(71);
        p["directIosIpaUrl"] = json!("/api/app/download/app-v3.3.0/ios");
        let parse = |p: &V, platform| parse_for_platform(p, "3.0.0", ORIGIN, platform);
        assert_eq!(parse(&p, "android")["downloadUrl"], GITHUB);
        assert_eq!(parse(&p, "android")["fileName"], "app.apk");
        assert_eq!(parse(&p, "android")["byteSize"], 71);
        assert_eq!(
            parse(&p, "ios")["downloadUrl"],
            format!("{ORIGIN}/api/app/download/app-v3.3.0/ios")
        );
        assert_eq!(parse(&p, "ios")["canInAppDownload"], false);
        assert!(parse(&p, "windows")["downloadUrl"].is_null());
        p["iosIpaUrl"] = json!(GITHUB.replace(".apk", ".ipa"));
        p["directIosIpaUrl"] = V::Null;
        assert_eq!(
            parse(&p, "ios")["downloadUrl"],
            GITHUB.replace(".apk", ".ipa")
        );
        p["directAndroidApkUrl"] = json!("/api/app/download/app-v3.3.0/android");
        assert_eq!(
            parse(&p, "android")["downloadUrl"],
            format!("{ORIGIN}/api/app/download/app-v3.3.0/android")
        );
        p["platformAssets"]["android"] = json!({"url": GITHUB});
        assert_eq!(parse(&p, "android")["downloadUrl"], GITHUB);
    }

    #[test]
    fn untrusted_metadata_cannot_offer_an_update() {
        for (key, bad) in [
            ("source", json!("unknown")),
            ("latestVersion", json!("03.3.0")),
            ("tagName", json!("v3.3.0")),
            ("title", json!("  ")),
            ("releaseUrl", json!("http://github.com")),
            ("notesSummary", json!([null])),
        ] {
            let mut p = release();
            p[key] = bad;
            let v = parse_update_info(&p, "3.2.0", ORIGIN);
            assert_eq!(v["status"], "unavailable");
            assert_eq!(v["hasUpdate"], false);
            assert!(v["releaseUrl"].is_null());
        }
        for bad in [
            json!("F".repeat(64)),
            json!("a".repeat(63)),
            json!("g".repeat(64)),
            json!(1),
        ] {
            let mut p = release();
            p["platformAssets"]["android"] = json!({"url": GITHUB, "sha256": bad});
            let v = parse_for_platform(&p, "3.2.0", ORIGIN, "android");
            assert!(v["downloadUrl"].is_null());
            assert_eq!(v["canInAppDownload"], false);
        }
    }

    #[test]
    fn fallback_requires_official_page_and_matching_asset() {
        let mut p = release();
        p["source"] = json!("fallback");
        p["releaseUrl"] = json!("https://github.com/Tzimtzum414/PowlShaw/releases/latest");
        let parse = |p: &V| parse_for_platform(p, "3.1.0", ORIGIN, "windows");
        let v = parse(&p);
        assert_eq!(v["isFallback"], true);
        assert_eq!(v["status"], "available");
        assert_eq!(v["canInAppDownload"], false);
        assert_eq!(v["releaseUrl"], p["releaseUrl"]);
        for bad in [
            GITHUB,
            "/api/app/download/app-v3.3.0/android",
            "/api/app/download/app-v3.1.0/windows",
        ] {
            p["platformAssets"]["windows"] = json!({"url":bad});
            assert_eq!(parse(&p)["canInAppDownload"], false);
        }
        p["platformAssets"]["windows"] = json!({"url":GITHUB.replace(".apk",".exe")});
        assert_eq!(parse(&p)["canInAppDownload"], false);
        p["platformAssets"]["windows"]["sha256"] = json!("ab".repeat(32));
        assert_eq!(parse(&p)["canInAppDownload"], true);
        p["releaseUrl"] = json!("https://powlshaw.com/");
        assert_eq!(parse(&p)["status"], "unavailable");
        p["releaseUrl"] = json!("https://evil.example/app");
        assert_eq!(parse(&p)["status"], "unavailable");
    }

    #[test]
    fn fallback_ios_and_invalid_size_are_notification_only() {
        let mut payload = release();
        payload["source"] = json!("fallback");
        payload["platformAssets"]["ios"] = json!({"url":GITHUB.replace(".apk",".ipa")});
        payload["platformAssets"]["windows"] =
            json!({"url":GITHUB.replace(".apk",".exe"),"byteSize":0});
        for platform in ["ios", "windows"] {
            let info = parse_for_platform(&payload, "3.2.0", ORIGIN, platform);
            assert_eq!(info["status"], "available");
            assert_eq!(info["isFallback"], true);
            assert_eq!(info["canInAppDownload"], false);
        }
    }

    #[test]
    fn stale_attempt_keeps_user_preferences_and_newer_retry() {
        let mut prefs = UpdatePrefs::default();
        prefs.merge(&json!({"lastAttemptAtMs":50,"lastErrorCode":"timeout"}));
        prefs.merge(
            &json!({"lastAttemptAtMs":0,"autoCheckOnLaunch":false,"autoUpdateEnabled":true,
            "ignoredVersion":"3.8.1","lastErrorCode":null,"consecutiveFailures":0}),
        );
        assert_eq!(prefs.last_attempt_at_ms, 50);
        assert_eq!(prefs.last_error_code.as_deref(), Some("timeout"));
        assert!(!prefs.auto_check_on_launch && prefs.auto_update_enabled);
        assert_eq!(prefs.ignored_version.as_deref(), Some("3.8.1"));
    }

    #[test]
    fn only_success_starts_cooldown() {
        let mut prefs = UpdatePrefs::default();
        for (at, min) in [(1, 5), (2, 30), (3, 120), (4, 120)] {
            prefs.merge(&json!({"lastAttemptAtMs":at,"lastErrorCode":"network_error"}));
            assert_eq!(prefs.next_retry_at_ms, at + min * 60_000);
            assert_eq!(prefs.last_success_at_ms, 0);
        }
        prefs.merge(&json!({"lastAttemptAtMs":5,"lastSuccessAtMs":5}));
        assert_eq!(prefs.last_success_at_ms, 5);
        assert_eq!(
            prefs.last_checked_version.as_deref(),
            Some(env!("CARGO_PKG_VERSION"))
        );
        assert_eq!(prefs.consecutive_failures, 0);
        assert_eq!(prefs.next_retry_at_ms, 0);
        assert!(prefs.last_error_code.is_none());
    }

    #[test]
    fn initial_download_is_pinned_to_api_or_repository() {
        assert!(initial_url(GITHUB, ORIGIN).is_some());
        assert!(
            initial_url(
                "https://updates.example/api/app/download/app-v3.3.0/linux",
                ORIGIN
            )
            .is_some()
        );
        for bad in [
            "http://updates.example/api/app/download/a",
            "https://updates.example:4040/api/app/download/a",
            "https://evil.example/api/app/download/a",
            "https://updates.example/api/app/download/../a",
            "https://updates.example/elsewhere",
            "https://github.com/other/repo/releases/download/app-v3.3.0/app.exe",
            "https://github.com/Tzimtzum414/PowlShaw/releases/download/app-vbad/app.exe",
            "https://release-assets.githubusercontent.com/app.exe",
        ] {
            assert!(initial_url(bad, ORIGIN).is_none());
        }
        assert!(initial_url("https://127.0.0.1/api/app/download/a", "https://127.0.0.1").is_none());
    }

    #[test]
    fn download_revalidates_platform_version_and_architecture() -> Result<()> {
        let mut input = DownloadInput {
            version: "3.3.0",
            download_url: GITHUB,
            file_name: "app.apk",
            sha256: None,
            byte_size: None,
        };
        input.platform_url(ORIGIN, "android")?;
        assert!(input.platform_url(ORIGIN, "windows").is_err());
        assert!(input.platform_url(ORIGIN, "ios").is_err());
        input.version = "3.4.0";
        assert!(input.platform_url(ORIGIN, "android").is_err());
        input.version = "3.3.0";
        input.file_name = "app-macos-x64.zip";
        let mac = GITHUB.replace("app.apk", input.file_name);
        input.download_url = &mac;
        input.platform_url(ORIGIN, "macos-x64")?;
        assert!(input.platform_url(ORIGIN, "macos-arm64").is_err());
        Ok(())
    }

    #[test]
    fn download_input_rejects_invalid_optional_values() -> Result<()> {
        let mut input = json!({"downloadUrl": GITHUB, "fileName": "app.apk", "version": "3.3.0"});
        DownloadInput::deserialize(&input)?.validate(ORIGIN)?;
        input["sha256"] = json!("f".repeat(63));
        assert!(
            DownloadInput::deserialize(&input)?
                .validate(ORIGIN)
                .is_err()
        );
        input["sha256"] = json!("f".repeat(64));
        input["byteSize"] = json!(MAX_BYTES + 1);
        assert!(
            DownloadInput::deserialize(&input)?
                .validate(ORIGIN)
                .is_err()
        );
        input["byteSize"] = json!(-1);
        assert!(DownloadInput::deserialize(&input).is_err());
        Ok(())
    }

    #[test]
    fn redirect_targets_are_https_and_public() {
        let origin = https_url(ORIGIN);
        let allowed = |s| redirect_allowed(&Url::parse(s).unwrap(), origin.as_ref(), 1);
        let cdn = Url::parse("https://release-assets.githubusercontent.com/app.zip").unwrap();
        assert!(redirect_allowed(&cdn, origin.as_ref(), 5));
        assert!(!redirect_allowed(&cdn, origin.as_ref(), 6));
        for url in [
            ORIGIN,
            "https://github.com",
            "https://release-assets.githubusercontent.com",
            "https://objects.githubusercontent.com",
            "https://powlshaw.com",
            "https://www.powlshaw.com",
            "https://bucket.r2.cloudflarestorage.com",
        ] {
            assert!(allowed(url));
        }
        for url in [
            "http://github.com",
            "https://evil.example",
            "https://github.com.evil.example",
            "https://r2.cloudflarestorage.com",
            "https://evilr2.cloudflarestorage.com",
            "https://localhost",
            "https://127.1",
            "https://[::1]",
            "https://192.168.0.1",
        ] {
            assert!(!allowed(url));
        }
        for ip in [
            "127.0.0.1",
            "169.254.1.1",
            "10.0.0.1",
            "172.16.0.1",
            "::ffff:127.0.0.1",
            "fd00::1",
        ] {
            assert!(!public_ip(ip.parse().unwrap()));
        }
    }

    #[test]
    fn canonical_version_and_checksum_syntax() {
        assert!(version_parts("3.10.0") > version_parts("3.9.8"));
        for bad in [
            "3.03.0",
            "3.3",
            "3.3.0.0",
            "+3.3.0",
            "3.3.0-beta",
            "3..0",
            " 3.3.0",
        ] {
            assert!(version_parts(bad).is_none());
        }
        assert!(valid_sha256(&"0a9f".repeat(16)));
        assert!(!valid_sha256(&"0".repeat(65)));
        assert!(!valid_sha256(&"AB".repeat(32)));
    }

    #[test]
    fn filenames_and_signatures_must_agree() {
        for bad in [
            "",
            ".exe",
            "x..y.zip",
            "../a.apk",
            "a/b.apk",
            "a\\b.deb",
            "a:exe.zip",
            "x.msi",
            "a.ipa",
            "a.EXE",
            "a b.zip",
            "a.exe.",
        ] {
            assert!(!safe_file_name(bad));
        }
        for (name, bytes) in [
            ("setup-1.0.exe", b"MZ".as_slice()),
            ("app_arm64.apk", b"PK\x03\x04"),
            ("app.x64.zip", b"PK\x03\x04"),
            ("app.deb", b"!<arch>\n"),
        ] {
            assert!(safe_file_name(name));
            assert!(valid_magic(name, bytes));
            assert!(!valid_magic(name, &bytes[..bytes.len() - 1]));
            assert!(!valid_magic(name, b"<html>"));
        }
    }

    #[test]
    fn stream_checks_size_signature_and_hash_across_short_reads() -> Result<()> {
        let data = b"!<arch>\npackage";
        let digest = format!("{:x}", Sha256::digest(data));
        let mut dest = Vec::new();
        let mut verified = false;
        let read = data[..2].chain(&data[2..]);
        let (size, sha) = stream_verified(
            read,
            &mut dest,
            "app.deb",
            Some(data.len() as u64),
            Some(&digest),
            |_, done| {
                verified = done;
                Ok(())
            },
        )?;
        assert!(verified);
        assert_eq!(&dest, data);
        assert_eq!(sha, digest);
        assert_eq!(size, data.len() as u64);
        let verify = |name, size, hash| {
            stream_verified(data.as_slice(), io::sink(), name, size, hash, |_, _| Ok(()))
        };
        let wrong = "0".repeat(64);
        let root = tempfile::tempdir_in(".")?;
        let partial = tempfile::NamedTempFile::new_in(root.path())?;
        let path = partial.path().to_owned();
        let error = stream_verified(
            data.as_slice(),
            partial,
            "app.deb",
            None,
            Some(&wrong),
            |_, _| Ok(()),
        )
        .unwrap_err();
        assert!(!path.exists());
        assert_eq!(
            error.downcast_ref::<ApiError>().unwrap().0,
            "checksum_mismatch"
        );
        assert!(verify("app.exe", None, None).is_err());
        assert!(verify("app.deb", Some(size - 1), None).is_err());
        assert!(verify("app.deb", Some(size + 1), None).is_err());
        assert!(check_size(MAX_BYTES, None).is_ok());
        assert!(check_size(MAX_BYTES + 1, None).is_err());
        Ok(())
    }

    #[test]
    fn cancellation_drops_partial_file_and_releases_slot() -> Result<()> {
        let root = tempfile::tempdir_in(".")?;
        let guard = DownloadGuard::begin()?;
        assert!(DownloadGuard::begin().is_err());
        let mut partial = tempfile::NamedTempFile::new_in(root.path())?;
        let path = partial.path().to_owned();
        let data = vec![0; 70_000];
        let result = stream_verified(
            data.as_slice(),
            &mut partial,
            "app.zip",
            None,
            None,
            |count, _| {
                if count > 0 {
                    assert_eq!(cancel_active()?["cancelled"], true);
                }
                guard.check()
            },
        );
        assert_eq!(
            result.unwrap_err().downcast_ref::<ApiError>().unwrap().0,
            "update_cancelled"
        );
        drop(partial);
        assert!(!path.exists());
        assert!(guard.finish().is_err());
        assert_eq!(cancel_active()?["cancelled"], false);
        DownloadGuard::begin()?.finish()?;
        Ok(())
    }

    #[test]
    fn confines_installer_and_detects_tampering_and_missing_files() -> Result<()> {
        let root = tempfile::tempdir_in(".")?;
        let dir = root.path().join("updates");
        fs::create_dir(&dir)?;
        let saved = dir.join("app.exe");
        let other = root.path().join("app.exe");
        fs::write(&saved, b"MZoriginal")?;
        fs::write(&other, b"MZother")?;
        let mut prefs = UpdatePrefs {
            last_downloaded_path: Some(saved.to_str().unwrap().to_owned()),
            last_downloaded_version: Some("3.3.0".into()),
            last_downloaded_file_name: Some("app.exe".into()),
            last_downloaded_sha256: Some(format!("{:x}", Sha256::digest(b"MZoriginal"))),
            ..Default::default()
        };
        assert_eq!(
            verified_installer(&dir, &prefs, None)?,
            saved.canonicalize()?
        );
        assert_eq!(
            verified_installer(&dir, &prefs, saved.canonicalize()?.to_str())?,
            saved.canonicalize()?
        );
        let unrelated = dir.join("unrelated.exe");
        fs::write(&unrelated, b"MZother")?;
        assert!(verified_installer(&dir, &prefs, unrelated.to_str()).is_err());
        assert!(verified_installer(&dir, &prefs, other.to_str()).is_err());
        assert!(confined_path(&dir, &dir.join("../updates/app.exe")).is_err());
        fs::create_dir(dir.join("folder.exe"))?;
        assert!(confined_path(&dir, &dir.join("folder.exe")).is_err());
        #[cfg(unix)]
        {
            let link = dir.join("link.exe");
            std::os::unix::fs::symlink(saved.canonicalize()?, &link)?;
            assert!(confined_path(&dir, &link).is_err());
        }
        fs::write(&saved, b"MZmodified")?;
        assert!(verified_installer(&dir, &prefs, saved.to_str()).is_err());
        fs::write(dir.join("old.zip"), b"old")?;
        fs::write(dir.join("keep.txt"), b"keep")?;
        remove_old_installers(&dir, &saved);
        assert!(saved.exists() && dir.join("keep.txt").exists());
        assert!(!dir.join("old.zip").exists());
        fs::remove_file(&saved)?;
        prefs.refresh(&dir);
        assert_eq!(prefs, UpdatePrefs::default());
        Ok(())
    }

    #[test]
    fn preference_patch_clamps_and_round_trips_through_client_settings() -> Result<()> {
        let root = tempfile::tempdir_in(".")?;
        let partition = Partition::open(&root.path().join("personal"), "device")?;
        commands::prepare(&partition)?;
        let mut prefs = UpdatePrefs::load(&partition)?;
        assert_eq!(prefs, UpdatePrefs::default());
        prefs.merge(&json!({
            "autoUpdateEnabled": true, "checkIntervalHours": 0, "lastCheckedAtMs": 42,
            "ignoredVersion": "3.3.0", "lastDownloadedPath": "fake.exe", "unknown": true,
        }));
        assert_eq!(prefs.check_interval_hours, 1);
        assert!(prefs.last_downloaded_path.is_none());
        prefs.merge(&json!({"checkIntervalHours": 999, "autoUpdateEnabled": 0,
            "lastCheckedAtMs": -1, "ignoredVersion": "bad", "autoCheckOnLaunch": false}));
        let stored = prefs.save(&partition)?;
        assert_eq!(stored["checkIntervalHours"], 168);
        assert_eq!(stored["ignoredVersion"], "3.3.0");
        assert_eq!(stored["lastCheckedAtMs"], 42);
        assert_eq!(stored["autoCheckOnLaunch"], false);
        assert_eq!(stored["autoUpdateEnabled"], true);
        assert!(stored.get("unknown").is_none());
        assert_eq!(UpdatePrefs::load(&partition)?, prefs);
        prefs.merge(&json!({"ignoredVersion": null}));
        assert!(prefs.ignored_version.is_none());
        Ok(())
    }
}
