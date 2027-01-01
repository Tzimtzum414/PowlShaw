use super::*;
use hmac::{Hmac, Mac};
use reqwest::{
    Method, Url,
    blocking::{Client, ClientBuilder, RequestBuilder, Response},
    redirect::Policy,
};
use std::{
    cell::RefCell,
    collections::HashSet,
    sync::{
        Arc, OnceLock, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use time::{OffsetDateTime, macros::format_description};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProxyMode {
    System,
    Direct,
    Custom,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfig {
    pub proxy_mode: ProxyMode,
    pub proxy_url: Option<String>,
    pub weak_network_mode: bool,
}

impl Default for NetworkConfig {
    fn default() -> Self {
        Self {
            proxy_mode: ProxyMode::System,
            proxy_url: None,
            weak_network_mode: false,
        }
    }
}

pub fn validate_proxy_url(raw: &str) -> Result<String> {
    // Check before trimming so a pasted CR/LF cannot disappear during normalization.
    ensure!(
        !raw.chars().any(char::is_control),
        "control character in proxy URL"
    );
    let raw = raw.trim();
    ensure!(!raw.is_empty(), "missing proxy URL");
    ensure!(
        raw.chars().count() <= 512,
        "proxy URL exceeds 512 characters"
    );
    ensure!(
        !raw.chars().any(char::is_whitespace),
        "whitespace in proxy URL"
    );
    let url = Url::parse(raw).context("invalid proxy URL")?;
    ensure!(
        matches!(url.scheme(), "http" | "https" | "socks5" | "socks5h"),
        "unsupported proxy protocol"
    );
    // URL parsing can otherwise turn a missing authority or dot segments into a valid root.
    let (_, authority) = raw.split_once("://").context("missing proxy host")?;
    let authority = authority.strip_suffix('/').unwrap_or(authority);
    // Url normalizes empty userinfo and an empty port away. Check the original delimiters.
    ensure!(
        !authority.contains('@'),
        "proxy credentials are not supported"
    );
    ensure!(
        !authority.ends_with(':') && url.port() != Some(0),
        "proxy port must be between 1 and 65535"
    );
    ensure!(
        url.host_str().is_some_and(|host| !host.is_empty())
            && !authority.contains(['/', '\\'])
            && matches!(url.path(), "" | "/")
            && url.query().is_none()
            && url.fragment().is_none(),
        "proxy URL must contain a host without a path, query or fragment"
    );
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn network_config_store() -> &'static RwLock<NetworkConfig> {
    static CONFIG: OnceLock<RwLock<NetworkConfig>> = OnceLock::new();
    CONFIG.get_or_init(|| RwLock::new(NetworkConfig::default()))
}

pub fn set_default_network_config(mut config: NetworkConfig) -> Result<()> {
    config.proxy_url = match config.proxy_mode {
        ProxyMode::Custom => Some(validate_proxy_url(
            config.proxy_url.as_deref().unwrap_or_default(),
        )?),
        ProxyMode::System | ProxyMode::Direct => None,
    };
    *network_config_store()
        .write()
        .unwrap_or_else(|e| e.into_inner()) = config;
    Ok(())
}

pub fn default_network_config() -> NetworkConfig {
    network_config_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

// Resolve the OS proxy once. A protocol retry must use exactly the same route,
// bypass list and certificate policy as the original connection.
#[derive(Clone)]
struct NetworkSnapshot {
    config: NetworkConfig,
    proxy: Option<reqwest::Proxy>,
    http1: Arc<OnceLock<Client>>,
}

impl NetworkSnapshot {
    fn resolve(config: &NetworkConfig) -> Result<Self> {
        let proxy = match config.proxy_mode {
            ProxyMode::System => {
                let snapshot = crate::system_proxy::current_system_network_snapshot();
                crate::system_proxy::effective_system_proxy(&snapshot)
                    .map(|p| {
                        crate::system_proxy::build_reqwest_proxy(&p.url, p.no_proxy.as_deref())
                    })
                    .transpose()?
            }
            ProxyMode::Direct => None,
            ProxyMode::Custom => Some(crate::system_proxy::build_reqwest_proxy(
                config.proxy_url.as_deref().unwrap_or_default(),
                None,
            )?),
        };
        Ok(Self {
            config: config.clone(),
            proxy,
            http1: Arc::default(),
        })
    }

    fn configure(&self, builder: ClientBuilder) -> ClientBuilder {
        // Explicit direct fallback for PAC-only snapshots is reported by the resolver.
        let mut builder = builder.no_proxy();
        if let Some(proxy) = &self.proxy {
            builder = builder.proxy(proxy.clone());
        }
        let (keepalive, pool_idle) = if self.config.weak_network_mode {
            builder = builder.http1_only();
            (20, 30)
        } else {
            (30, 45)
        };
        builder
            .connect_timeout(self.config.connect_timeout())
            .timeout(self.config.request_timeout())
            .tcp_keepalive(Duration::from_secs(keepalive))
            .pool_idle_timeout(Duration::from_secs(pool_idle))
    }

    fn client(&self, builder: ClientBuilder) -> Result<Client> {
        Ok(self
            .configure(builder.redirect(Policy::none()))
            .build()
            .map_err(reqwest::Error::without_url)?)
    }

    fn http1_client(&self) -> Result<Client> {
        if let Some(client) = self.http1.get() {
            return Ok(client.clone());
        }
        let client = self.client(Client::builder().https_only(true).http1_only())?;
        Ok(self.http1.get_or_init(|| client).clone())
    }
}

pub fn apply_network_config(
    builder: ClientBuilder,
    config: &NetworkConfig,
) -> Result<ClientBuilder> {
    Ok(NetworkSnapshot::resolve(config)?.configure(builder))
}

pub struct CloudClient {
    client: Client,
    network: NetworkSnapshot,
}

impl CloudClient {
    pub fn new(config: &NetworkConfig) -> Result<Self> {
        Self::from_builder(config, Client::builder().https_only(true))
    }

    pub fn from_builder(config: &NetworkConfig, builder: ClientBuilder) -> Result<Self> {
        let network = NetworkSnapshot::resolve(config)?;
        Ok(Self {
            client: network.client(builder)?,
            network,
        })
    }

    pub fn config(&self) -> &NetworkConfig {
        &self.network.config
    }

    pub fn send(&self, request: RequestBuilder, repeatable: bool) -> Result<Response> {
        RetryState::start(
            request,
            repeatable,
            current_active_control(),
            self.config(),
            Some(self.network.clone()),
        )
    }
}

impl std::ops::Deref for CloudClient {
    type Target = Client;
    fn deref(&self) -> &Client {
        &self.client
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SyncPhase {
    Preparing,
    MetadataUpload,
    MetadataDownload,
    OriginalsUpload,
    OriginalsDownload,
    Auditing,
    Pruning,
    Completed,
    Cancelled,
    Failed,
    Partial,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgressUpdate {
    pub phase: SyncPhase,
    pub book_id: Option<String>,
    pub book_title: Option<String>,
    pub completed_items: usize,
    pub total_items: usize,
    pub completed_bytes: u64,
    pub total_bytes: u64,
    pub bytes_per_sec: u64,
    pub message: String,
}

#[derive(Debug)]
pub struct SyncCancelled;

impl std::fmt::Display for SyncCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("sync cancelled")
    }
}

impl std::error::Error for SyncCancelled {}

#[derive(Clone, Default)]
pub struct SyncControl {
    pub cancel: Arc<AtomicBool>,
    pub progress: Option<Arc<dyn Fn(SyncProgressUpdate) + Send + Sync>>,
}

impl SyncControl {
    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    pub fn check_cancelled(&self) -> Result<()> {
        if self.is_cancelled() {
            return Err(SyncCancelled.into());
        }
        Ok(())
    }

    pub fn emit(&self, update: SyncProgressUpdate) {
        if let Some(callback) = &self.progress {
            callback(update);
        }
    }
}

thread_local! {
    static ACTIVE_CONTROL: RefCell<Option<SyncControl>> = const { RefCell::new(None) };
}

/// Install a control for synchronous calls on this thread, including nested scopes.
pub fn with_active_control<T>(control: &SyncControl, f: impl FnOnce() -> T) -> T {
    struct Restore(Option<SyncControl>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ACTIVE_CONTROL.replace(self.0.take());
        }
    }
    let _restore = Restore(ACTIVE_CONTROL.replace(Some(control.clone())));
    f()
}

pub fn current_active_control() -> Option<SyncControl> {
    ACTIVE_CONTROL.with_borrow(Clone::clone)
}

pub fn sleep_cancellable(delay: Duration, control: Option<&SyncControl>) -> Result<()> {
    let started = Instant::now();
    loop {
        if let Some(control) = control {
            control.check_cancelled()?;
        }
        let remaining = delay.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Ok(());
        }
        std::thread::sleep(remaining.min(Duration::from_millis(50)));
    }
}

fn large_chunk(key: &str) -> bool {
    let (tail, asset) = if let Some(tail) = key.strip_prefix("vault/books/") {
        (tail, false)
    } else if let Some(tail) = key
        .strip_prefix("vault/assets/v1/dictionaries/")
        .or_else(|| key.strip_prefix("vault/assets/v1/fonts/"))
    {
        (tail, true)
    } else {
        return false;
    };
    let Some((hash, name)) = tail.split_once('/') else {
        return false;
    };
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    // Only a single numbered chunk can claim the larger bound. Metadata,
    // escaped separators, path components and signed indices never qualify.
    let index = if asset {
        let name = name.strip_prefix("chunk-").unwrap_or(name);
        name.strip_suffix(".bin")
            .or_else(|| name.strip_suffix(".chunk"))
            .unwrap_or(name)
    } else {
        name
    };
    !index.is_empty()
        && index.len() <= 10
        && index.bytes().all(|b| b.is_ascii_digit())
        && index.parse::<u32>().is_ok()
}

pub fn object_limit(key: &str) -> usize {
    if large_chunk(key) {
        2 << 20
    } else {
        MAX_SEGMENT
    }
}

impl NetworkConfig {
    fn connect_timeout(&self) -> Duration {
        Duration::from_secs(if self.weak_network_mode { 20 } else { 12 })
    }
    // Absolute deadlines per HTTP attempt, including connection and response body.
    fn request_timeout(&self) -> Duration {
        Duration::from_secs(if self.weak_network_mode { 90 } else { 45 })
    }
    // Maximum gap between body reads. Unrelated to idle connection pooling.
    fn read_idle_timeout(&self) -> Duration {
        Duration::from_secs(if self.weak_network_mode { 30 } else { 15 })
    }
    pub fn chunk_timeout(&self) -> Duration {
        Duration::from_secs(if self.weak_network_mode { 120 } else { 60 })
    }
    pub fn quota_timeout(&self) -> Duration {
        Duration::from_secs(if self.weak_network_mode { 25 } else { 15 })
    }
    pub fn probe_timeout(&self) -> Duration {
        self.connect_timeout()
    }
    pub fn max_retry_after_seconds(&self) -> u64 {
        if self.weak_network_mode { WEAK } else { NORMAL }.max_after_secs
    }
}

// Compatibility entry points for adapters that construct their own reqwest Client.
pub fn chunk_timeout() -> Duration {
    default_network_config().chunk_timeout()
}
pub fn quota_timeout() -> Duration {
    default_network_config().quota_timeout()
}
pub fn probe_timeout() -> Duration {
    default_network_config().probe_timeout()
}
pub trait Cloud {
    // Flat Graph folders and Depth:1 WebDAV cannot list a single key prefix.
    fn needs_prune_guard(&self) -> bool {
        false
    }
    fn has_new_barrier(&self, hash: &str) -> Result<bool> {
        let prefix = format!("vault/book-deletions/{hash}.");
        Ok(self.list(&prefix)?.iter().any(|k| {
            k.strip_prefix(&prefix)
                .is_some_and(crate::originals::active_barrier)
        }))
    }
    fn list(&self, prefix: &str) -> Result<Vec<String>>;
    fn put_new(&self, key: &str, body: &[u8]) -> Result<()>;
    fn get(&self, key: &str) -> Result<Vec<u8>>;
    fn delete(&self, _key: &str) -> Result<()> {
        anyhow::bail!("deletion unsupported")
    }
    fn collection(&self, _path: &str) -> Result<()> {
        Ok(())
    }
}
pub trait GoogleDrive: Cloud {
    fn drive_file_root(&self) -> &str;
}
pub trait OneDrive: Cloud {
    fn app_folder(&self) -> &str;
}

/// The native sync engine uses the same journal and book paths for all providers.
pub enum CloudBackend {
    WebDavOrS3(Remote),
    GoogleDrive(GoogleDriveRemote),
    OneDrive(crate::OneDriveRemote),
}

impl CloudBackend {
    fn cloud(&self) -> &dyn Cloud {
        match self {
            Self::WebDavOrS3(remote) => remote,
            Self::GoogleDrive(remote) => remote,
            Self::OneDrive(remote) => remote,
        }
    }

    /// Keep the legacy sync command's unit result. Its error remains downcastable
    /// to ConnectionTestError for WebDAV and S3.
    pub fn test_connection(&self) -> Result<()> {
        match self {
            Self::WebDavOrS3(remote) => remote.test_connection().map(|_| ()).map_err(Into::into),
            Self::OneDrive(remote) => remote.root().map(|_| ()),
            Self::GoogleDrive(remote) => remote.test_connection().map(|_| ()),
        }
    }
}

impl Cloud for CloudBackend {
    fn needs_prune_guard(&self) -> bool {
        self.cloud().needs_prune_guard()
    }
    fn has_new_barrier(&self, hash: &str) -> Result<bool> {
        self.cloud().has_new_barrier(hash)
    }
    fn collection(&self, path: &str) -> Result<()> {
        self.cloud().collection(path)
    }
    fn delete(&self, key: &str) -> Result<()> {
        self.cloud().delete(key)
    }
    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        self.cloud().list(prefix)
    }

    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        self.cloud().put_new(key, body)
    }

    fn get(&self, key: &str) -> Result<Vec<u8>> {
        self.cloud().get(key)
    }
}

pub enum Credentials {
    Basic(String, String),
    Bearer(String),
    S3 {
        access: String,
        secret: String,
        region: String,
    },
}
pub struct Remote {
    base: Url,
    client: CloudClient,
    credentials: Credentials,
}
fn hmac(key: &[u8], s: &str) -> Vec<u8> {
    let mut h = Hmac::<Sha256>::new_from_slice(key).expect("valid key length");
    h.update(s.as_bytes());
    h.finalize().into_bytes().to_vec()
}
/// Relative ASCII cloud path, including the empty root and collection prefixes.
pub fn safe_cloud_path(path: &str) -> bool {
    !path.starts_with('/')
        && path.split('/').all(|s| {
            s != "."
                && s != ".."
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        })
}
/// Only a direct object GET or a completed exact-name search may signal absence.
/// A 404 on the parent, listing or a stale Drive id is not that signal.
#[derive(Debug)]
pub struct CloudObjectMissing;

impl std::fmt::Display for CloudObjectMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("cloud object not found")
    }
}
impl std::error::Error for CloudObjectMissing {}

// time is built without its parsing feature. Validate the three HTTP-date
// forms with its calendar checks, including the obsolete two-digit year rule.
fn http_date(value: &str, now: OffsetDateTime) -> Option<i64> {
    fn digits(s: &str, width: usize) -> Option<u8> {
        (s.len() == width && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
    }
    let mut words = value.split_ascii_whitespace();
    let weekday = words.next()?;
    let first = words.next()?;
    let (day, month, year, clock) = if weekday.ends_with(',') {
        let date = if first.contains('-') {
            let mut parts = first.split('-');
            let day = digits(parts.next()?, 2)?;
            let month = parts.next()?;
            let short = i32::from(digits(parts.next()?, 2)?);
            if parts.next().is_some() {
                return None;
            }
            let year = now.year() + 50 - (now.year() + 50 - short).rem_euclid(100);
            (day, month, year, words.next()?)
        } else {
            let month = words.next()?;
            let year = words.next()?;
            if year.len() != 4 {
                return None;
            }
            (digits(first, 2)?, month, year.parse().ok()?, words.next()?)
        };
        if words.next()? != "GMT" {
            return None;
        }
        date
    } else {
        let day = words.next()?;
        let clock = words.next()?;
        let year = words.next()?;
        if day.len() > 2 || year.len() != 4 {
            return None;
        }
        (digits(day, day.len())?, first, year.parse().ok()?, clock)
    };
    let month = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
    .iter()
    .position(|m| *m == month)?;
    let date =
        time::Date::from_calendar_date(year, time::Month::try_from(month as u8 + 1).ok()?, day)
            .ok()?;
    let mut hms = clock.split(':');
    let timestamp = date
        .with_hms(
            digits(hms.next()?, 2)?,
            digits(hms.next()?, 2)?,
            digits(hms.next()?, 2)?,
        )
        .ok()?;
    let name = date.weekday().to_string();
    let weekday = weekday.strip_suffix(',').unwrap_or(weekday);
    if words.next().is_some() || hms.next().is_some() || (weekday != name && weekday != &name[..3])
    {
        return None;
    }
    Some(timestamp.assume_utc().unix_timestamp())
}

fn parse_retry_after(value: &str, now: OffsetDateTime) -> Option<u64> {
    let value = value.trim();
    if value.bytes().all(|b| b.is_ascii_digit()) {
        return value.parse().ok();
    }
    // HTTP dates have second precision. Subtracting whole seconds rounds the
    // remaining wait up, so an automatic retry never runs before the date.
    Some((http_date(value, now)? - now.unix_timestamp()).max(0) as u64)
}

impl CloudClient {
    pub fn retry_after(response: &Response) -> Option<u64> {
        let header = response.headers().get(reqwest::header::RETRY_AFTER)?;
        parse_retry_after(header.to_str().ok()?, OffsetDateTime::now_utc())
    }
}

#[derive(Debug)]
struct RetryAfter {
    status: reqwest::StatusCode,
    seconds: u64,
}

impl std::fmt::Display for RetryAfter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "cloud HTTP {}; Retry-After: {}",
            self.status, self.seconds
        )
    }
}

impl ByosFailure {
    /// Extract a server cooldown through anyhow contexts without parsing diagnostics.
    pub fn retry_after_seconds(error: &anyhow::Error) -> Option<u64> {
        if let Some(after) = error.downcast_ref::<RetryAfter>() {
            return Some(after.seconds);
        }
        error
            .downcast_ref::<crate::drive::DriveHttpError>()?
            .retry_after
    }
}

struct RetryBudget {
    delays_ms: &'static [u64],
    max_after_secs: u64,
}

const NORMAL: RetryBudget = RetryBudget {
    delays_ms: &[400, 1000, 2200],
    max_after_secs: 10,
};
const WEAK: RetryBudget = RetryBudget {
    delays_ms: &[600, 1500, 3000, 5000],
    max_after_secs: 15,
};

impl RetryBudget {
    fn retry_delay(
        &self,
        attempt: usize,
        retry_after: Option<&reqwest::header::HeaderValue>,
    ) -> Option<Duration> {
        let delay = Duration::from_millis(*self.delays_ms.get(attempt)?);
        let Some(header) = retry_after else {
            return Some(delay);
        };
        let seconds = parse_retry_after(header.to_str().ok()?, OffsetDateTime::now_utc())?;
        (seconds <= self.max_after_secs).then_some(delay.max(Duration::from_secs(seconds)))
    }

    fn response_retry_delay(
        &self,
        status: u16,
        idempotent: bool,
        attempt: usize,
        retry_after: Option<&reqwest::header::HeaderValue>,
    ) -> Option<Duration> {
        match (idempotent, status) {
            // Never automatically replay non-idempotent creates even on 429; caller decides.
            (true, 429 | 503) => self.retry_delay(attempt, retry_after),
            (true, 408 | 500 | 502 | 504) => self.retry_delay(attempt, None),
            _ => None,
        }
    }
}

#[test]
fn throttling_has_a_finite_budget_and_respects_retry_after() {
    let budget = RetryBudget {
        delays_ms: &[250, 500],
        max_after_secs: 3,
    };
    assert_eq!(
        budget.retry_delay(0, None),
        Some(Duration::from_millis(250))
    );
    assert_eq!(
        budget.retry_delay(1, None),
        Some(Duration::from_millis(500))
    );
    assert_eq!(budget.retry_delay(2, None), None);
    assert_eq!(
        budget.retry_delay(0, Some(&"2".parse().unwrap())),
        Some(Duration::from_secs(2))
    );
    assert_eq!(budget.retry_delay(0, Some(&"120".parse().unwrap())), None);
}

#[test]
fn gateway_errors_retry_only_reads_and_writes_require_explicit_throttling() {
    let budget = RetryBudget {
        delays_ms: &[250, 500],
        max_after_secs: 3,
    };
    for status in 502..=504 {
        assert!(budget.response_retry_delay(status, true, 0, None).is_some());
        assert!(budget.response_retry_delay(status, true, 2, None).is_none());
        assert!(
            budget
                .response_retry_delay(status, false, 0, None)
                .is_none()
        );
    }
    let after = reqwest::header::HeaderValue::from_static("1");
    assert!(budget.response_retry_delay(429, false, 0, None).is_none());
    assert!(
        budget
            .response_retry_delay(429, false, 0, Some(&after))
            .is_none()
    );
    assert!(
        budget
            .response_retry_delay(429, true, 0, Some(&after))
            .is_some()
    );
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TransportFailure {
    ProxyAuth,
    Certificate,
    Http2,
    Dns,
    Timeout,
    Reset,
    Interrupted,
    Other,
}

impl TransportFailure {
    fn retryable(self) -> bool {
        matches!(
            self,
            Self::Http2 | Self::Dns | Self::Timeout | Self::Reset | Self::Interrupted
        )
    }

    fn label(self) -> &'static str {
        match self {
            Self::ProxyAuth => "cloud HTTP 407 proxy authentication required",
            Self::Certificate => "cloud TLS certificate verification failed",
            Self::Http2 => "cloud HTTP/2 protocol error",
            Self::Dns => "cloud DNS lookup failed",
            Self::Timeout => "cloud network timeout",
            Self::Reset => "cloud connection reset",
            Self::Interrupted => "cloud connection interrupted",
            Self::Other => "cloud transport error",
        }
    }
}

fn classify_transport(
    mut source: Option<&(dyn std::error::Error + 'static)>,
    transient: bool,
) -> TransportFailure {
    use TransportFailure::*;
    use io::ErrorKind;
    let mut kind = if transient { Interrupted } else { Other };
    while let Some(cause) = source {
        let message = cause.to_string().to_ascii_lowercase();
        let has = |markers: &[&str]| markers.iter().any(|s| message.contains(s));
        let io = cause.downcast_ref::<io::Error>().map(io::Error::kind);
        let req = cause.downcast_ref::<reqwest::Error>();
        // Examine the entire chain: a TLS failure can be wrapped as a reset or
        // a connect error. Never try a different protocol for certificate errors.
        if has(&[
            "certificate",
            "unknownissuer",
            "unknown issuer",
            "certnotvalid",
            "cert_verify_failed",
        ]) {
            return Certificate;
        }
        if has(&[
            "proxy authentication",
            "proxy auth",
            "proxy_auth",
            "http 407",
            "407 proxy",
        ]) || req
            .and_then(reqwest::Error::status)
            .is_some_and(|s| s.as_u16() == 407)
        {
            kind = ProxyAuth;
        } else if kind != ProxyAuth {
            if has(&[
                "http2",
                "http/2",
                "stream reset",
                "reset stream",
                "goaway",
                "go_away",
                "protocol_error",
                "h2 protocol",
            ]) {
                kind = Http2;
            } else if kind != Http2 {
                if has(&[
                    "dns",
                    "failed to lookup address",
                    "name or service not known",
                    "no such host",
                ]) {
                    kind = Dns;
                } else if req.is_some_and(reqwest::Error::is_timeout)
                    || io == Some(ErrorKind::TimedOut)
                    || has(&["timed out", "timeout"])
                {
                    kind = Timeout;
                } else if matches!(
                    io,
                    Some(
                        ErrorKind::ConnectionReset
                            | ErrorKind::ConnectionAborted
                            | ErrorKind::BrokenPipe
                    )
                ) || has(&[
                    "connection reset",
                    "connection closed before message completed",
                    "broken pipe",
                ]) {
                    kind = Reset;
                } else if kind == Other
                    && (matches!(
                        io,
                        Some(
                            ErrorKind::UnexpectedEof
                                | ErrorKind::Interrupted
                                | ErrorKind::WouldBlock
                        )
                    ) || has(&[
                        "unexpected eof",
                        "unexpected end of file",
                        "body write aborted",
                        "end of file before message length reached",
                    ]))
                {
                    kind = Interrupted;
                }
            }
        }
        source = cause.source();
    }
    kind
}

pub fn is_transient_transport_error(error: &reqwest::Error) -> bool {
    !error.is_builder() && request_failure(error).retryable()
}

#[cfg(test)]
fn transient_error_chain(
    source: Option<&(dyn std::error::Error + 'static)>,
    transient: bool,
) -> bool {
    classify_transport(source, transient).retryable()
}

pub fn send_cloud_request(request: RequestBuilder, idempotent: bool) -> Result<Response> {
    send_cloud_request_controlled(request, idempotent, None)
}

/// Compatibility API for externally built requests. Never replace an unknown
/// client's proxy, TLS or redirect policy with a newly constructed client.
pub fn send_cloud_request_controlled(
    request: RequestBuilder,
    idempotent: bool,
    control: Option<&SyncControl>,
) -> Result<Response> {
    RetryState::start(
        request,
        idempotent,
        control.cloned().or_else(current_active_control),
        &default_network_config(),
        None,
    )
}

struct RetryState {
    request: RequestBuilder,
    control: Option<SyncControl>,
    budget: RetryBudget,
    attempt: usize,
    network: Option<NetworkSnapshot>,
    http1: bool,
}

// Keep the continuation on the response, never in a global map. RequestBuilder
// can own a Send-only reader. The mutex satisfies Extensions' Sync requirement.
type BodyRetry = Arc<std::sync::Mutex<RetryState>>;

#[derive(Clone)]
struct BodyPolicy {
    idle: Duration,
    control: Option<SyncControl>,
}

fn send_attempt(
    request: RequestBuilder,
    network: Option<&NetworkSnapshot>,
    fallback: Option<Client>,
    control: Option<&SyncControl>,
) -> reqwest::Result<Response> {
    let (client, request) = request.build_split();
    let mut request = request?;
    let client = if let Some(fallback) = fallback {
        *request.version_mut() = reqwest::Version::HTTP_11;
        fallback
    } else {
        client
    };
    // Blocking ClientBuilder::timeout caps individual waits. Set the underlying
    // request deadline too, preserving explicit chunk, quota and probe limits.
    if let Some(network) = network {
        request
            .timeout_mut()
            .get_or_insert(network.config.request_timeout());
    }
    let mut response = client.execute(request)?;
    if let Some(network) = network {
        response.extensions_mut().insert(BodyPolicy {
            idle: network.config.read_idle_timeout(),
            control: control.cloned(),
        });
    }
    Ok(response)
}

impl RetryState {
    fn start(
        request: RequestBuilder,
        repeatable: bool,
        control: Option<SyncControl>,
        config: &NetworkConfig,
        network: Option<NetworkSnapshot>,
    ) -> Result<Response> {
        if !repeatable {
            if let Some(c) = &control {
                c.check_cancelled()?;
            }
            return send_attempt(request, network.as_ref(), None, control.as_ref())
                .map_err(send_error);
        }
        Self {
            request,
            control,
            network,
            budget: if config.weak_network_mode {
                WEAK
            } else {
                NORMAL
            },
            attempt: 0,
            http1: false,
        }
        .send()
    }

    fn backoff(&mut self, delay: Duration) -> Result<()> {
        self.attempt += 1;
        let jitter = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos()
            % 180;
        sleep_cancellable(
            delay + Duration::from_millis(jitter.into()),
            self.control.as_ref(),
        )
    }

    fn retry(&mut self, kind: TransportFailure) -> Result<bool> {
        if !kind.retryable() {
            return Ok(false);
        }
        let Some(delay) = self.budget.retry_delay(self.attempt, None) else {
            return Ok(false);
        };
        if kind == TransportFailure::Http2 {
            if self.http1
                || self
                    .network
                    .as_ref()
                    .is_some_and(|n| n.config.weak_network_mode)
            {
                return Ok(false);
            }
            self.http1 = self.network.is_some();
        }
        self.backoff(delay)?;
        Ok(true)
    }

    fn send(mut self) -> Result<Response> {
        loop {
            if let Some(control) = &self.control {
                control.check_cancelled()?;
            }
            let request = self
                .request
                .try_clone()
                .context("unrepeatable cloud request")?;
            let fallback = if self.http1 {
                Some(
                    self.network
                        .as_ref()
                        .context("missing HTTP/1 client")?
                        .http1_client()?,
                )
            } else {
                None
            };
            let result = send_attempt(
                request,
                self.network.as_ref(),
                fallback,
                self.control.as_ref(),
            );
            match result {
                Ok(mut response) => {
                    if let Some(delay) = self.budget.response_retry_delay(
                        response.status().as_u16(),
                        true,
                        self.attempt,
                        response.headers().get(reqwest::header::RETRY_AFTER),
                    ) {
                        drop(response);
                        self.backoff(delay)?;
                        continue;
                    }
                    if response.status().is_success() && self.attempt < self.budget.delays_ms.len()
                    {
                        response
                            .extensions_mut()
                            .insert(BodyRetry::new(std::sync::Mutex::new(self)));
                    }
                    return Ok(response);
                }
                Err(error) => {
                    let error = error.without_url();
                    if error.is_builder() || !self.retry(request_failure(&error))? {
                        return Err(send_error(error));
                    }
                }
            }
        }
    }
}

fn request_failure(error: &reqwest::Error) -> TransportFailure {
    classify_transport(
        Some(error),
        error.is_timeout() || error.is_connect() || error.is_body(),
    )
}

fn send_error(error: reqwest::Error) -> anyhow::Error {
    let error = error.without_url();
    let label = request_failure(&error).label();
    anyhow::Error::new(error).context(label)
}

pub(crate) fn status_error(response: &Response) -> anyhow::Error {
    let status = response.status();
    if matches!(status.as_u16(), 429 | 503)
        && let Some(seconds) = CloudClient::retry_after(response)
        && let Err(error) = response.error_for_status_ref()
    {
        return anyhow::Error::new(error.without_url()).context(RetryAfter { status, seconds });
    }
    let message = match status.as_u16() {
        407 => TransportFailure::ProxyAuth.label().to_owned(),
        _ => format!("cloud HTTP {status}"),
    };
    match response.error_for_status_ref() {
        Err(e) => anyhow::Error::new(e.without_url()).context(message),
        Ok(_) => anyhow::anyhow!(message),
    }
}

// The blocking reqwest client has no separate read_timeout. Keep one bounded
// progress signal per response. If the caller cancels or times out, the reader
// exits on its next read or at the request deadline. It never issues requests.
fn read_body(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    use std::sync::mpsc::{self, RecvTimeoutError, TrySendError};
    let policy = response.extensions_mut().remove::<BodyPolicy>();
    let mut reader = response.take(limit.saturating_add(1) as u64);
    let Some(policy) = policy else {
        // Externally built clients own their timeouts, including unbounded ones.
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes)?;
        return Ok(bytes);
    };
    if let Some(control) = &policy.control {
        control.check_cancelled()?;
    }
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("byos-read".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            let mut block = [0; 16 * 1024];
            let result = loop {
                match reader.read(&mut block) {
                    Ok(0) => break Ok(bytes),
                    Ok(n) => {
                        if matches!(tx.try_send(None), Err(TrySendError::Disconnected(_))) {
                            return;
                        }
                        bytes.extend_from_slice(&block[..n]);
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) => break Err(e),
                }
            };
            let _ = tx.send(Some(result));
        })?;
    let mut progress = Instant::now();
    loop {
        if let Some(control) = &policy.control {
            control.check_cancelled()?;
        }
        let remaining = policy.idle.saturating_sub(progress.elapsed());
        let wait = if policy.control.is_some() {
            remaining.min(Duration::from_millis(50))
        } else {
            remaining
        };
        match rx.recv_timeout(wait) {
            Ok(Some(result)) => {
                if let Some(control) = &policy.control {
                    control.check_cancelled()?;
                }
                return Ok(result?);
            }
            Ok(None) => progress = Instant::now(),
            Err(RecvTimeoutError::Timeout) if progress.elapsed() >= policy.idle => {
                return Err(
                    io::Error::new(io::ErrorKind::TimedOut, "cloud read idle timeout").into(),
                );
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => anyhow::bail!("cloud response body interrupted"),
        }
    }
}

impl CloudClient {
    pub fn read_error_body(response: Response, limit: usize) -> Result<Vec<u8>> {
        let bytes = read_body(response, limit).map_err(|error| {
            if error.is::<SyncCancelled>() {
                error
            } else {
                anyhow::anyhow!("cloud error body interrupted")
            }
        })?;
        ensure!(bytes.len() <= limit, "cloud response too large");
        Ok(bytes)
    }
}

/// Retry from byte zero, sharing the send budget. Never concatenate a partial
/// read, reinterpret a changed status, or retry a size/validation failure.
pub fn read_cloud_response(mut resp: Response, limit: usize) -> Result<Vec<u8>> {
    let expected = resp.status();
    loop {
        if !expected.is_success()
            || expected == reqwest::StatusCode::PARTIAL_CONTENT
            || resp.status() != expected
        {
            return Err(status_error(&resp));
        }
        let retry = resp.extensions_mut().remove::<BodyRetry>();
        let error = match read_body(resp, limit) {
            Ok(bytes) => {
                ensure!(bytes.len() <= limit, "cloud response too large");
                return Ok(bytes);
            }
            Err(error) if error.is::<SyncCancelled>() => return Err(error),
            Err(error) => error,
        };
        let kind = classify_transport(
            Some(error.as_ref()),
            error
                .downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::Other),
        );
        if let Some(mut state) = retry
            .and_then(Arc::into_inner)
            .and_then(|m| m.into_inner().ok())
            && state.retry(kind)?
        {
            resp = state.send()?;
            continue;
        }
        // Body errors can contain signed URLs. Expose only a stable diagnostic.
        anyhow::bail!("cloud response body interrupted: {}", kind.label());
    }
}
fn encode(s: &str) -> String {
    const SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'~');
    percent_encoding::utf8_percent_encode(s, SET).to_string()
}
impl Remote {
    /// WebDAV servers generally require explicit parents. S3 prefixes are implicit.
    pub fn collection(&self, path: &str) -> Result<()> {
        if matches!(self.credentials, Credentials::Basic(..)) {
            ensure!(path.ends_with('/') && safe_cloud_path(path));
            let response = self.client.send(
                self.request(
                    Method::from_bytes(b"MKCOL")?,
                    path,
                    "",
                    &[],
                    OffsetDateTime::now_utc(),
                )?,
                true,
            )?;
            if !response.status().is_success() && response.status().as_u16() != 405 {
                return Err(status_error(&response));
            }
        }
        Ok(())
    }
    /// For S3, base includes the bucket in the host or path.
    pub fn new(base: &str, credentials: Credentials) -> Result<Self> {
        Self::new_with_network(base, credentials, default_network_config())
    }

    pub fn new_with_network(
        base: &str,
        credentials: Credentials,
        config: impl std::borrow::Borrow<NetworkConfig>,
    ) -> Result<Self> {
        let mut base = Url::parse(base)?;
        ensure!(
            base.scheme() == "https"
                && base.username().is_empty()
                && base.password().is_none()
                && base.query().is_none()
                && base.fragment().is_none()
        );
        if !base.path().ends_with('/') {
            base.path_segments_mut()
                .map_err(|_| anyhow::anyhow!("base"))?
                .push("");
        }
        Ok(Self {
            base,
            credentials,
            client: CloudClient::new(config.borrow())?,
        })
    }
    fn request(
        &self,
        method: Method,
        key: &str,
        query: &str,
        body: &[u8],
        now: OffsetDateTime,
    ) -> Result<RequestBuilder> {
        ensure!(safe_cloud_path(key));
        let mut url = self.base.clone();
        if !key.is_empty() {
            url = self.base.join(key)?;
        }
        if !query.is_empty() {
            url.set_query(Some(query));
        }
        let mut req = self.client.request(method.clone(), url.clone());
        if method == Method::PUT {
            req = req.header("If-None-Match", "*").body(body.to_vec());
        }
        Ok(match &self.credentials {
            Credentials::Basic(u, p) => req.basic_auth(u, Some(p)),
            Credentials::Bearer(s) => req.bearer_auth(s),
            Credentials::S3 {
                access,
                secret,
                region,
            } => {
                let timestamp = now.format(format_description!(
                    "[year][month][day]T[hour][minute][second]Z"
                ))?;
                let day = &timestamp[..8];
                let scope = format!("{day}/{region}/s3/aws4_request");
                let payload = digest(body);
                let host = url.authority();
                let signed = "host;x-amz-content-sha256;x-amz-date";
                let canonical = format!(
                    "{method}\n{}\n{query}\nhost:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{timestamp}\n\n{signed}\n{payload}",
                    url.path()
                );
                let sign = format!(
                    "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
                    digest(canonical)
                );
                let mut k = format!("AWS4{secret}").into_bytes();
                for part in [day, region.as_str(), "s3", "aws4_request"] {
                    k = hmac(&k, part);
                }
                let signature = hmac(&k, &sign)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>();
                req.header("x-amz-content-sha256",payload).header("x-amz-date",timestamp).header("Authorization",format!("AWS4-HMAC-SHA256 Credential={access}/{scope}, SignedHeaders={signed}, Signature={signature}"))
            }
        })
    }

    fn probe_request(&self) -> Result<RequestBuilder> {
        let request = if matches!(self.credentials, Credentials::S3 { .. }) {
            // Reuse the normal SigV4 path, including custom ports and bucket paths.
            self.request(Method::HEAD, "", "", &[], OffsetDateTime::now_utc())?
        } else {
            self.request(
                Method::from_bytes(b"PROPFIND")?,
                "",
                "",
                b"",
                OffsetDateTime::now_utc(),
            )?
            .header("Depth", "0")
            .header("Content-Length", "0")
        };
        Ok(request.timeout(self.client.config().probe_timeout()))
    }

    /// Test the configured root once without writing, listing children or invoking
    /// the sync engine's throttling/retry loop.
    pub fn test_connection(&self) -> Result<ConnectionTestResult, ConnectionTestError> {
        let started = Instant::now();
        let response = self
            .probe_request()
            .and_then(|request| request.send().map_err(|error| error.without_url().into()))
            .map_err(|error| probe_failure(started, None, Some(&error)))?;
        let status = response.status().as_u16();
        let s3 = matches!(self.credentials, Credentials::S3 { .. });
        // A login page returning 200 is not a successful WebDAV multistatus.
        if !matches!((s3, status), (true, 200..=299) | (false, 207)) {
            return Err(probe_failure(started, Some(status), None));
        }
        Ok(ConnectionTestResult {
            ok: true,
            latency_ms: started.elapsed().as_millis() as u64,
            detail: if s3 {
                "已连接 S3 存储桶"
            } else {
                "已连接 WebDAV 目录"
            },
        })
    }
}

pub fn proxy_failure(
    started: Instant,
    status: Option<u16>,
    error: Option<&anyhow::Error>,
) -> Option<ConnectionTestError> {
    let status = status.or_else(|| {
        error?
            .downcast_ref::<reqwest::Error>()?
            .status()
            .map(|s| s.as_u16())
    });
    let kind = error.map(|e| classify_transport(Some(e.as_ref()), false));
    let status = status.or((kind == Some(TransportFailure::ProxyAuth)).then_some(407));
    let proxy = status == Some(407)
        || (kind != Some(TransportFailure::Certificate)
            && error.is_some_and(|e| {
                e.chain()
                    .any(|cause| cause.to_string().to_ascii_lowercase().contains("proxy"))
            }));
    proxy.then(|| ConnectionTestError {
        ok: false,
        latency_ms: started.elapsed().as_millis() as u64,
        error_code: "proxy_error",
        detail: "代理连接失败，请检查代理地址和端口",
        status,
    })
}

fn probe_failure(
    started: Instant,
    status: Option<u16>,
    error: Option<&anyhow::Error>,
) -> ConnectionTestError {
    if let Some(failure) = proxy_failure(started, status, error) {
        return failure;
    }
    let kind = error.map(|e| classify_transport(Some(e.as_ref()), false));
    let timeout = kind == Some(TransportFailure::Timeout);
    let tls = error.is_some_and(|e| {
        e.chain().any(|cause| {
            let message = cause.to_string().to_ascii_lowercase();
            ["certificate", "tls", "ssl", "unknownissuer"]
                .iter()
                .any(|s| message.contains(s))
        })
    });
    let (error_code, detail) = match status {
        Some(429) => ("rate_limited", "请求过于频繁，请稍后重试"),
        Some(503) => ("service_unavailable", "服务暂时不可用，请稍后重试"),
        _ if kind == Some(TransportFailure::Dns) => ("dns_error", "域名解析失败，请检查网络设置"),
        _ if kind == Some(TransportFailure::Reset) => {
            ("connection_reset", "连接已重置，请稍后重试")
        }
        _ if kind == Some(TransportFailure::Http2) => ("http2_error", "HTTP/2 协议错误"),
        Some(401 | 403) => ("auth_failed", "验证失败，请检查账号、凭据和访问权限"),
        Some(404 | 410) => ("not_found", "找不到目录或存储桶，请检查地址"),
        _ if timeout || matches!(status, Some(408 | 504)) => ("timeout", "连接超时，请稍后重试"),
        _ if tls => ("tls_error", "无法验证服务器证书，请检查地址和系统时间"),
        _ => ("network_error", "无法连接存储服务，请检查地址和网络"),
    };
    ConnectionTestError {
        ok: false,
        latency_ms: started.elapsed().as_millis() as u64,
        error_code,
        detail,
        status,
    }
}

const MAX_S3_PAGES: usize = 1024;

fn next_s3_token(
    doc: &roxmltree::Document<'_>,
    seen: &mut HashSet<String>,
) -> Result<Option<String>> {
    let field = |name: &str| {
        doc.descendants()
            .find(|n| n.has_tag_name(name))
            .and_then(|n| n.text())
    };
    match field("IsTruncated").map(str::trim) {
        Some("false") => return Ok(None),
        Some("true") => {}
        _ => anyhow::bail!("incomplete listing: invalid S3 truncation flag"),
    }
    // Every prior page supplied a distinct token. Count this page too,
    // even if none of its keys passed the prefix and path checks.
    ensure!(
        seen.len() + 1 < MAX_S3_PAGES,
        "incomplete listing: S3 page limit exceeded"
    );
    let next = field("NextContinuationToken")
        .filter(|token| !token.trim().is_empty())
        .context("incomplete listing: missing S3 continuation token")?;
    // Keep a fixed-size fingerprint per opaque token, not whole XML-sized strings.
    ensure!(
        seen.insert(digest(next)),
        "incomplete listing: repeated S3 continuation token"
    );
    Ok(Some(format!("continuation-token={}&", encode(next))))
}

impl Cloud for Remote {
    fn needs_prune_guard(&self) -> bool {
        matches!(self.credentials, Credentials::Basic(..))
    }

    fn collection(&self, path: &str) -> Result<()> {
        Remote::collection(self, path)
    }
    fn delete(&self, key: &str) -> Result<()> {
        ensure!(!key.is_empty() && !key.ends_with('/'));
        let response = self.client.send(
            self.request(Method::DELETE, key, "", &[], OffsetDateTime::now_utc())?,
            true,
        )?;
        if !response.status().is_success() && response.status() != reqwest::StatusCode::NOT_FOUND {
            return Err(status_error(&response));
        }
        Ok(())
    }
    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!(body.len() <= object_limit(key));
        let response = self.client.send(
            self.request(Method::PUT, key, "", body, OffsetDateTime::now_utc())?
                .timeout(self.client.config().chunk_timeout()),
            true,
        )?;
        if response.status().as_u16() == 412 {
            ensure!(self.get(key)? == body, "cloud conflict");
        } else if !response.status().is_success() {
            return Err(status_error(&response));
        }
        Ok(())
    }
    fn get(&self, key: &str) -> Result<Vec<u8>> {
        let response = self.client.send(
            self.request(Method::GET, key, "", &[], OffsetDateTime::now_utc())?
                .timeout(self.client.config().chunk_timeout()),
            true,
        )?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(CloudObjectMissing.into());
        }
        read_cloud_response(response, object_limit(key))
    }
    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        ensure!(safe_cloud_path(prefix));
        let s3 = matches!(self.credentials, Credentials::S3 { .. });
        let mut token = String::new();
        let mut seen = HashSet::new();
        let mut keys = Vec::new();
        loop {
            let req = if s3 {
                let q = format!("{token}list-type=2&prefix={}", encode(prefix));
                self.request(Method::GET, "", &q, &[], OffsetDateTime::now_utc())?
            } else {
                self.request(
                    Method::from_bytes(b"PROPFIND")?,
                    prefix,
                    "",
                    &[],
                    OffsetDateTime::now_utc(),
                )?
                .header("Depth", "1")
                .header("Content-Type", "application/xml")
                .body("<d:propfind xmlns:d='DAV:'><d:prop><d:getetag/></d:prop></d:propfind>")
            };
            let response = self.client.send(req, true)?;
            if !s3
                && prefix.starts_with("vault/books/")
                && response.status() == reqwest::StatusCode::NOT_FOUND
            {
                return Ok(Vec::new());
            }
            if !response.status().is_success() {
                return Err(status_error(&response));
            }
            if !s3 {
                ensure!(
                    response.status().as_u16() == 207,
                    "incomplete listing: unexpected WebDAV status {}",
                    response.status()
                );
            }
            let raw = String::from_utf8(read_cloud_response(response, 4 << 20)?)?;
            let doc =
                roxmltree::Document::parse(&raw).context("incomplete listing: invalid XML")?;
            if !s3 {
                ensure!(
                    doc.root_element().has_tag_name("multistatus"),
                    "incomplete listing: unexpected WebDAV XML root"
                );
            }
            for node in doc
                .descendants()
                .filter(|n| n.has_tag_name(if s3 { "Key" } else { "href" }))
            {
                let raw = node.text().context("key")?;
                let key = if s3 {
                    raw.to_owned()
                } else {
                    let url = self.base.join(raw)?;
                    ensure!(url.origin() == self.base.origin());
                    percent_encoding::percent_decode_str(
                        url.path().strip_prefix(self.base.path()).context("root")?,
                    )
                    .decode_utf8()?
                    .into_owned()
                };
                if key != prefix && key.starts_with(prefix) && safe_cloud_path(&key) {
                    keys.push(key);
                }
            }
            ensure!(
                keys.len() <= 100_000,
                "incomplete listing: key limit exceeded"
            );
            if !s3 {
                break;
            }
            let Some(next) = next_s3_token(&doc, &mut seen)? else {
                break;
            };
            token = next;
        }
        Ok(keys)
    }
}

#[cfg(test)]
mod transport_tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    fn local_client() -> Result<CloudClient> {
        CloudClient::from_builder(
            &NetworkConfig {
                proxy_mode: ProxyMode::Direct,
                ..Default::default()
            },
            Client::builder(),
        )
    }

    fn respond(
        server: impl FnOnce(std::net::TcpStream) -> io::Result<()> + Send + 'static,
    ) -> Result<(String, std::thread::JoinHandle<io::Result<()>>)> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}/private", listener.local_addr()?);
        let thread = std::thread::spawn(move || {
            let (socket, _) = listener.accept()?;
            socket.set_read_timeout(Some(Duration::from_secs(3)))?;
            let mut input = BufReader::new(&socket);
            let mut line = String::new();
            loop {
                line.clear();
                if input.read_line(&mut line)? == 0 || line == "\r\n" {
                    break;
                }
            }
            server(socket)
        });
        Ok((url, thread))
    }

    #[test]
    fn retry_after_http_dates_round_up_and_never_wait_for_past_dates() {
        let now = time::macros::datetime!(1994-11-06 08:49:17.5 UTC);
        for value in [
            "Sun, 06 Nov 1994 08:49:37 GMT",
            "Sunday, 06-Nov-94 08:49:37 GMT",
            "Sun Nov  6 08:49:37 1994",
        ] {
            assert_eq!(parse_retry_after(value, now), Some(20));
        }
        assert_eq!(
            parse_retry_after("Sun, 06 Nov 1994 08:49:16 GMT", now),
            Some(0)
        );
        for invalid in [
            "-1",
            "+2",
            "1.2",
            "",
            "Sun, 31 Feb 1994 08:49:37 GMT",
            "Sun, 06 Nov 1994 08:49:37 GMT private",
        ] {
            assert_eq!(parse_retry_after(invalid, now), None);
        }
    }

    #[test]
    fn long_cooldowns_pass_through_typed_and_legacy_classification() -> Result<()> {
        let client = local_client()?;
        for status in [429, 503] {
            let date = (OffsetDateTime::now_utc() + time::Duration::seconds(120)).format(
                format_description!("[weekday repr:short], [day] [month repr:short] [year] [hour]:[minute]:[second] GMT")
            )?;
            for header in ["120".to_owned(), date] {
                let (url, server) = respond(move |mut socket| {
                    write!(
                        socket,
                        "HTTP/1.1 {status} Busy\r\nRetry-After: {header}\r\nContent-Length: 0\r\n\r\n"
                    )
                })?;
                let response = client.send(client.get(url), true)?;
                server.join().unwrap()?;
                let error = read_cloud_response(response, 1)
                    .unwrap_err()
                    .context("transfer");
                let delay = ByosFailure::retry_after_seconds(&error).unwrap();
                assert!((115..=120).contains(&delay));
                assert!(format!("{error:#}").contains(&format!("Retry-After: {delay}")));
                assert!(!format!("{error:#}").contains("private"));
                let failure = crate::error::classify_sync_error(
                    &error,
                    SyncStage::DownloadingSegments,
                    "onedrive",
                );
                assert_eq!(failure.http_status, Some(status));
                assert_eq!(failure.retry_after_seconds, Some(delay));
            }
        }
        let drive = anyhow::Error::new(crate::drive::DriveHttpError {
            status: 429,
            retry_after: Some(20),
            code: "rate_limited",
        })
        .context("Drive");
        assert_eq!(ByosFailure::retry_after_seconds(&drive), Some(20));
        assert!(format!("{drive:#}").contains("Retry-After: 20"));
        assert_eq!(
            ByosFailure::retry_after_seconds(&anyhow::anyhow!("Retry-After: 6")),
            None
        );
        Ok(())
    }

    #[test]
    fn cancellation_interrupts_server_cooldown() -> Result<()> {
        let client = local_client()?;
        let control = SyncControl::default();
        let cancel = control.cancel.clone();
        let (url, server) = respond(move |mut socket| {
            write!(
                socket,
                "HTTP/1.1 503 Busy\r\nRetry-After: 5\r\nContent-Length: 0\r\n\r\n"
            )?;
            std::thread::sleep(Duration::from_millis(150));
            cancel.store(true, Ordering::Release);
            Ok(())
        })?;
        let started = Instant::now();
        let error =
            with_active_control(&control, || client.send(client.get(url), true)).unwrap_err();
        server.join().unwrap()?;
        assert!(error.is::<SyncCancelled>());
        assert!(started.elapsed() < Duration::from_secs(3));
        Ok(())
    }

    #[test]
    fn delayed_headers_and_continuous_slow_body_reset_idle_timer() -> Result<()> {
        let client = local_client()?;
        let (url, server) = respond(|mut socket| {
            std::thread::sleep(Duration::from_millis(400));
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n")?;
            for c in b"abcdef" {
                std::thread::sleep(Duration::from_millis(120));
                socket.write_all(&[*c])?;
            }
            Ok(())
        })?;
        let mut response = client.send(client.get(url), false)?;
        response
            .extensions_mut()
            .get_mut::<BodyPolicy>()
            .unwrap()
            .idle = Duration::from_millis(450);
        assert_eq!(read_cloud_response(response, 6)?, b"abcdef");
        server.join().unwrap()?;
        Ok(())
    }

    #[test]
    fn stalled_body_times_out_or_cancels_before_request_deadline() -> Result<()> {
        let client = local_client()?;
        for cancel in [false, true] {
            let control = SyncControl::default();
            let signal = control.cancel.clone();
            let (done, release) = std::sync::mpsc::channel();
            let (url, server) = respond(move |mut socket| {
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nx")?;
                if cancel {
                    std::thread::sleep(Duration::from_millis(100));
                    signal.store(true, Ordering::Release);
                }
                let _ = release.recv_timeout(Duration::from_secs(3));
                Ok(())
            })?;
            let mut response =
                with_active_control(&control, || client.send(client.get(url), false))?;
            if !cancel {
                response
                    .extensions_mut()
                    .get_mut::<BodyPolicy>()
                    .unwrap()
                    .idle = Duration::from_millis(250);
            }
            let start = Instant::now();
            let error = read_cloud_response(response, 2).unwrap_err();
            assert!(start.elapsed() < Duration::from_secs(2));
            done.send(())?;
            server.join().unwrap()?;
            if cancel {
                assert!(error.is::<SyncCancelled>());
            } else {
                assert!(error.to_string().contains("timeout"), "{error}");
                assert!(start.elapsed() >= Duration::from_millis(240));
            }
        }
        Ok(())
    }

    #[test]
    fn continuous_bytes_do_not_extend_absolute_deadline() -> Result<()> {
        let client = local_client()?;
        let (url, server) = respond(|mut socket| {
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n")?;
            for _ in 0..20 {
                if socket.write_all(b"x").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(75));
            }
            Ok(())
        })?;
        let response = client.send(client.get(url).timeout(Duration::from_millis(500)), false)?;
        let error = read_cloud_response(response, 20).unwrap_err();
        server.join().unwrap()?;
        assert!(error.to_string().contains("timeout"), "{error}");
        Ok(())
    }

    #[test]
    fn only_numbered_chunks_in_known_namespaces_get_large_limits() {
        let digest = "a5".repeat(32);
        for kind in ["dictionaries", "fonts"] {
            let prefix = format!("vault/assets/v1/{kind}/{digest}");
            for chunk in ["0", "000001.bin", "chunk-42.bin", "3.chunk"] {
                assert_eq!(object_limit(&format!("{prefix}/{chunk}")), 2 << 20);
            }
            for invalid in [
                "",
                ".",
                "..",
                "../0",
                "0/1",
                "%2e%2e",
                "0\\1",
                "manifest.json",
                "chunk-.bin",
                "+1",
                "4294967296",
                "1.bin?x",
                "1.bin/..",
                "0.bin.bin",
            ] {
                assert_eq!(object_limit(&format!("{prefix}/{invalid}")), MAX_SEGMENT);
            }
        }
        assert_eq!(object_limit(&format!("vault/books/{digest}/0")), 2 << 20);
        for bad in ["a".repeat(63), "g".repeat(64), "0".repeat(65)] {
            for prefix in ["vault/books", "vault/assets/v1/fonts"] {
                assert_eq!(object_limit(&format!("{prefix}/{bad}/1")), MAX_SEGMENT);
            }
        }
        for prefix in [
            "vault/assets/v2/fonts",
            "vault/assets/v1/images",
            "vault/extensions/v1/fonts",
        ] {
            assert_eq!(object_limit(&format!("{prefix}/{digest}/1")), MAX_SEGMENT);
        }
    }

    #[test]
    fn protocol_markers_are_retryable_but_auth_and_certificates_win() {
        use TransportFailure::*;
        for message in [
            "http2 error",
            "HTTP/2 protocol",
            "stream reset",
            "GOAWAY",
            "PROTOCOL_ERROR",
        ] {
            let kind = classify_transport(Some(&io::Error::other(message)), false);
            assert_eq!(kind, Http2);
            assert!(kind.retryable());
        }
        for (message, expected) in [
            ("HTTP/2 invalid peer certificate", Certificate),
            ("proxy authentication required", ProxyAuth),
            ("DNS lookup failed", Dns),
            ("connection reset", Reset),
            ("timed out", Timeout),
        ] {
            let kind = classify_transport(Some(&io::Error::other(message)), true);
            assert_eq!(kind, expected);
            assert_eq!(kind.retryable(), !matches!(kind, Certificate | ProxyAuth));
        }
    }

    #[test]
    fn proxy_and_throttle_diagnostics_preserve_status_without_raw_headers() -> Result<()> {
        let auth = anyhow::anyhow!("proxy authentication required");
        let failure = probe_failure(Instant::now(), None, Some(&auth));
        assert_eq!(failure.status, Some(407));
        assert_eq!(failure.error_code, "proxy_error");
        for (status, expected) in [(429, "rate_limited"), (503, "service_unavailable")] {
            let failure = probe_failure(Instant::now(), Some(status), None);
            assert_eq!(failure.error_code, expected);
            assert_eq!(failure.status, Some(status));
        }
        let cert = anyhow::anyhow!("proxy TLS certificate verification failed");
        assert_eq!(
            probe_failure(Instant::now(), None, Some(&cert)).error_code,
            "tls_error"
        );
        Ok(())
    }

    #[test]
    fn configured_client_owns_its_timeouts_and_protocol_fallback() -> Result<()> {
        let mut network = NetworkConfig {
            proxy_mode: ProxyMode::Direct,
            ..Default::default()
        };
        let client = CloudClient::new(&network)?;
        network.weak_network_mode = true;
        assert_eq!(client.config().connect_timeout(), Duration::from_secs(12));
        assert_eq!(client.config().request_timeout(), Duration::from_secs(45));
        assert_eq!(client.config().read_idle_timeout(), Duration::from_secs(15));
        assert_eq!(network.connect_timeout(), Duration::from_secs(20));
        assert_eq!(network.request_timeout(), Duration::from_secs(90));
        assert_eq!(network.read_idle_timeout(), Duration::from_secs(30));
        assert_eq!(client.config().chunk_timeout(), Duration::from_secs(60));
        assert_eq!(client.config().quota_timeout(), Duration::from_secs(15));
        assert_eq!(client.config().probe_timeout(), Duration::from_secs(12));
        assert_eq!(network.chunk_timeout(), Duration::from_secs(120));
        let mut state = RetryState {
            request: client.get("https://example.test/"),
            control: None,
            budget: RetryBudget {
                delays_ms: &[0, 0],
                max_after_secs: 1,
            },
            attempt: 0,
            network: Some(client.network.clone()),
            http1: false,
        };
        assert!(state.retry(TransportFailure::Http2)?);
        assert!(state.http1);
        assert!(!state.retry(TransportFailure::Http2)?);
        assert!(!state.retry(TransportFailure::Certificate)?);
        assert_eq!(state.attempt, 1);
        Ok(())
    }

    // Send a truncated body after successful headers. No external networking.
    fn interrupted_read(repeatable: bool, limit: usize) -> Result<Vec<u8>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}/chunk", listener.local_addr()?);
        listener.set_nonblocking(true)?;
        let server = std::thread::spawn(move || -> Result<()> {
            let start = Instant::now();
            for bytes in ["bad", "good"] {
                let mut socket = loop {
                    match listener.accept() {
                        Ok((socket, _)) => break socket,
                        Err(e)
                            if e.kind() == io::ErrorKind::WouldBlock
                                && start.elapsed() < Duration::from_secs(4) =>
                        {
                            std::thread::sleep(Duration::from_millis(10))
                        }
                        Err(e) => return Err(e.into()),
                    }
                };
                // Winsock can inherit nonblocking mode from the polling listener.
                // The request reader below expects blocking I/O with a deadline.
                socket.set_nonblocking(false)?;
                socket.set_read_timeout(Some(Duration::from_secs(2)))?;
                let mut reader = BufReader::new(&socket);
                let mut line = String::new();
                reader.read_line(&mut line)?;
                ensure!(line.starts_with("GET /chunk "));
                loop {
                    line.clear();
                    ensure!(reader.read_line(&mut line)? > 0);
                    if line == "\r\n" {
                        break;
                    }
                }
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{bytes}"
                )?;
                if !repeatable || limit < 3 {
                    break;
                }
            }
            Ok(())
        });
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()?;
        let result = send_cloud_request(client.get(url), repeatable)
            .and_then(|response| read_cloud_response(response, limit));
        server.join().expect("loopback responder")?;
        result
    }

    #[test]
    fn interrupted_get_restarts_from_zero_and_respects_limits() -> Result<()> {
        assert_eq!(interrupted_read(true, 4)?, b"good");
        assert!(
            interrupted_read(false, 4)
                .unwrap_err()
                .to_string()
                .contains("interrupted")
        );
        assert!(
            interrupted_read(true, 2)
                .unwrap_err()
                .to_string()
                .contains("too large")
        );
        Ok(())
    }
}

#[test]
fn proxy_urls_strip_root_slash_for_ipv6_and_ipv4() -> Result<()> {
    assert_eq!(
        validate_proxy_url("http://[::1]:7890/")?,
        "http://[::1]:7890"
    );
    assert_eq!(
        validate_proxy_url("http://127.0.0.1:7890/")?,
        "http://127.0.0.1:7890"
    );
    Ok(())
}

#[test]
fn proxy_authority_allows_ipv6_and_only_usable_ports() -> Result<()> {
    assert_eq!(
        validate_proxy_url("http://[::1]:7890")?,
        "http://[::1]:7890"
    );
    for valid in [
        "https://[::1]",
        "http://proxy.example:1",
        "https://proxy.example:65535/",
    ] {
        assert_eq!(validate_proxy_url(valid)?, valid.trim_end_matches('/'));
    }
    for invalid in [
        "http://[::1]:0",
        "http://[::1]:65536",
        "http://proxy.example:/",
        "http://proxy.example:-1",
        "http://@proxy.example",
        "https://%3CREDACTED%3E@[::1]:7890",
        "http://proxy.example\r\n",
        "http://[::1]:7890/a",
        "http://[::1]?",
        "https://[::1]#fragment",
        "socks4://[::1]:7890",
        "ftp://[::1]",
    ] {
        assert!(validate_proxy_url(invalid).is_err());
    }
    Ok(())
}

#[test]
fn weak_clients_ignore_inactive_proxies_and_sanitize_invalid_custom_urls() -> Result<()> {
    let mut config = NetworkConfig {
        proxy_mode: ProxyMode::Direct,
        proxy_url: Some("http://proxy.example:0".into()),
        weak_network_mode: true,
    };
    let remote = |config: &NetworkConfig| {
        Remote::new_with_network(
            "https://example.test",
            Credentials::Bearer("<REDACTED>".into()),
            config,
        )
    };
    let drive = |config: &NetworkConfig| {
        GoogleDriveRemote::new_with_network("<REDACTED>".into(), None, config)
    };
    remote(&config)?;
    drive(&config)?;
    config.proxy_mode = ProxyMode::Custom;
    for error in [
        remote(&config).err().context("accepted invalid proxy")?,
        drive(&config).err().context("accepted invalid proxy")?,
    ] {
        let diagnostic = format!("{error:#} {error:?}");
        assert!(!diagnostic.contains("proxy.example"));
        assert!(!diagnostic.contains("<REDACTED>"));
    }
    for proxy in ["http://[::1]:7890", "socks5://localhost:1080"] {
        config.proxy_url = Some(proxy.into());
        remote(&config)?;
        drive(&config)?;
        OneDriveRemote::new_with_network("<REDACTED>".into(), None, &config)?;
    }
    Ok(())
}

#[test]
fn proxy_urls_and_defaults_are_validated_before_publication() -> Result<()> {
    struct Reset(NetworkConfig);
    impl Drop for Reset {
        fn drop(&mut self) {
            set_default_network_config(self.0.clone()).unwrap();
        }
    }
    let _reset = Reset(default_network_config());
    assert_eq!(
        serde_json::to_value(NetworkConfig::default())?,
        json!({"proxyMode":"system","proxyUrl":null,"weakNetworkMode":false})
    );
    assert_eq!(
        validate_proxy_url(" http://127.0.0.1:7890 ")?,
        "http://127.0.0.1:7890"
    );
    let custom = NetworkConfig {
        proxy_mode: ProxyMode::Custom,
        proxy_url: Some(" https://PROXY.example:8443 ".into()),
        weak_network_mode: true,
    };
    set_default_network_config(custom.clone())?;
    let saved = default_network_config();
    assert_eq!(
        saved.proxy_url.as_deref(),
        Some("https://proxy.example:8443")
    );
    assert!(saved.weak_network_mode);
    for raw in [
        "",
        " ",
        "socks4://127.0.0.1:1080",
        "ftp://proxy.example",
        "file:///local",
        "http://",
        "http:///proxy.example",
        "http://proxy.example/path",
        "http://proxy.example/..",
        "http://proxy.example?q",
        "http://proxy.example#part",
        "http://proxy example",
        "http://proxy\n.example",
        "http://proxy\0.example",
    ] {
        assert!(validate_proxy_url(raw).is_err());
    }
    assert!(validate_proxy_url(&format!("http://{}", "x".repeat(506))).is_err());
    let missing = NetworkConfig {
        proxy_url: None,
        ..custom.clone()
    };
    assert!(set_default_network_config(missing.clone()).is_err());
    assert_eq!(default_network_config(), saved);
    assert!(
        Remote::new_with_network(
            "https://example.test",
            Credentials::Bearer("<REDACTED>".into()),
            &missing
        )
        .is_err()
    );
    assert!(GoogleDriveRemote::new_with_network("<REDACTED>".into(), None, missing).is_err());
    set_default_network_config(NetworkConfig {
        proxy_mode: ProxyMode::Direct,
        ..custom
    })?;
    assert_eq!(default_network_config().proxy_url, None);
    Ok(())
}

#[test]
fn cancellation_interrupts_a_long_backoff() {
    let control = SyncControl::default();
    let cancel = control.cancel.clone();
    let started = Instant::now();
    let worker = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(75));
        cancel.store(true, Ordering::Release);
    });
    let result = sleep_cancellable(Duration::from_secs(5), Some(&control));
    worker.join().unwrap();
    assert!(result.unwrap_err().is::<SyncCancelled>());
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn active_control_is_thread_local_and_restored_after_unwinding() {
    let outer = SyncControl::default();
    outer.cancel.store(true, Ordering::Release);
    with_active_control(&outer, || {
        assert!(
            std::thread::spawn(|| current_active_control().is_none())
                .join()
                .unwrap()
        );
        with_active_control(&SyncControl::default(), || {
            assert!(!current_active_control().unwrap().is_cancelled());
        });
        assert!(current_active_control().unwrap().is_cancelled());
        let result = std::panic::catch_unwind(|| {
            with_active_control(&SyncControl::default(), || {
                panic!("exercise scoped control cleanup")
            });
        });
        assert!(result.is_err());
        assert!(current_active_control().unwrap().is_cancelled());
    });
    assert!(current_active_control().is_none());
}

#[test]
fn retry_schedules_and_server_limits_are_bounded() {
    for (budget, expected) in [
        (NORMAL, &[400, 1000, 2200][..]),
        (WEAK, &[600, 1500, 3000, 5000]),
    ] {
        for status in [408, 429, 500, 502, 503, 504] {
            for (attempt, ms) in expected.iter().enumerate() {
                assert_eq!(
                    budget.response_retry_delay(status, true, attempt, None),
                    Some(Duration::from_millis(*ms))
                );
            }
            assert!(
                budget
                    .response_retry_delay(status, true, expected.len(), None)
                    .is_none()
            );
            assert!(
                budget
                    .response_retry_delay(status, false, 0, None)
                    .is_none()
            );
        }
        for status in [401, 403, 404, 407, 412, 501] {
            assert!(budget.response_retry_delay(status, true, 0, None).is_none());
        }
    }
    for status in [429, 503] {
        let after = |value: &str| {
            NORMAL.response_retry_delay(status, true, 0, Some(&value.parse().unwrap()))
        };
        assert_eq!(after("10"), Some(Duration::from_secs(10)));
        assert_eq!(after("11"), None);
        assert_eq!(after("invalid"), None);
    }
    let write = |status, value: &str| {
        WEAK.response_retry_delay(status, false, 0, Some(&value.parse().unwrap()))
    };
    assert_eq!(write(429, "3"), None);
    assert_eq!(write(429, "4"), None);
    assert_eq!(write(503, "1"), None);
}

#[test]
fn transient_io_errors_do_not_override_certificate_failures() {
    use io::ErrorKind;
    for kind in [
        ErrorKind::ConnectionReset,
        ErrorKind::ConnectionAborted,
        ErrorKind::BrokenPipe,
        ErrorKind::UnexpectedEof,
        ErrorKind::TimedOut,
        ErrorKind::Interrupted,
        ErrorKind::WouldBlock,
    ] {
        assert!(transient_error_chain(Some(&io::Error::from(kind)), false));
    }
    assert!(!transient_error_chain(
        Some(&io::Error::from(ErrorKind::InvalidData)),
        false
    ));
    let cert = io::Error::new(
        ErrorKind::ConnectionReset,
        "invalid peer certificate: UnknownIssuer",
    );
    assert!(!transient_error_chain(Some(&cert), true));
    let dropped = io::Error::other("connection closed before message completed");
    assert!(transient_error_chain(Some(&dropped), false));
}

#[test]
fn proxy_diagnostics_are_sanitized_and_builder_errors_are_terminal() -> Result<()> {
    let error = anyhow::anyhow!("proxy tunnel refused");
    let failure = probe_failure(Instant::now(), None, Some(&error));
    assert_eq!(failure.error_code, "proxy_error");
    assert_eq!(failure.detail, "代理连接失败，请检查代理地址和端口");
    let error = Client::builder()
        .no_proxy()
        .build()?
        .get("http://")
        .build()
        .unwrap_err();
    assert!(error.is_builder());
    assert!(!is_transient_transport_error(&error));
    Ok(())
}

#[test]
fn s3_listing_rejects_cycles_missing_tokens_and_excess_pages() -> Result<()> {
    let mut seen = HashSet::new();
    let mut page = |token: &str| {
        let xml = format!(
            "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>{token}</NextContinuationToken></ListBucketResult>"
        );
        next_s3_token(&roxmltree::Document::parse(&xml)?, &mut seen)
    };
    assert_eq!(page("a+")?.as_deref(), Some("continuation-token=a%2B&"));
    assert!(page("b")?.is_some());
    assert!(page("a+").is_err());
    assert!(page(" ").is_err());
    for n in 2..MAX_S3_PAGES - 1 {
        assert!(page(&n.to_string())?.is_some());
    }
    assert!(page("overflow").is_err());
    let last = roxmltree::Document::parse(
        "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
    )?;
    assert!(next_s3_token(&last, &mut seen)?.is_none());
    Ok(())
}

#[test]
fn requests() -> Result<()> {
    let t = OffsetDateTime::from_unix_timestamp(1369353600)?;
    let s = Remote::new(
        "https://examplebucket.s3.amazonaws.com/",
        Credentials::S3 {
            region: "us-east-1".into(),
            access: "example".into(),
            secret: "key".into(),
        },
    )?;
    let probe = s.probe_request()?.build()?;
    assert_eq!(probe.method(), Method::HEAD);
    assert!(probe.headers().contains_key("authorization"));
    assert_eq!(probe.timeout(), Some(&s.client.config().probe_timeout()));
    let req = s.request(Method::PUT, "a.ndjson", "", b"abc", t)?.build()?;
    assert_eq!(req.headers()["if-none-match"], "*");
    assert_eq!(req.headers()["x-amz-date"], "20130524T000000Z");
    assert!(
        req.headers()["authorization"].to_str()?.ends_with(
            "Signature=bf91cc7ab917ec47faddbbe53c13365037c902ed6bc5e6c76891371e1758227a"
        )
    );
    assert!(s.request(Method::GET, "../other", "", &[], t).is_err());
    let d = Remote::new(
        "https://example.org/dav",
        Credentials::Bearer("example".into()),
    )?;
    let probe = d.probe_request()?.build()?;
    assert_eq!(probe.method().as_str(), "PROPFIND");
    assert_eq!(probe.headers()["Depth"], "0");
    assert!(probe.headers().contains_key("authorization"));
    assert_eq!(probe.timeout(), Some(&d.client.config().probe_timeout()));
    for (status, expected) in [
        (401, "auth_failed"),
        (403, "auth_failed"),
        (404, "not_found"),
        (407, "proxy_error"),
        (504, "timeout"),
        (500, "network_error"),
    ] {
        let error = probe_failure(Instant::now(), Some(status), None);
        assert_eq!(error.error_code, expected);
        assert_eq!(serde_json::to_value(error)?["errorCode"], expected);
    }
    let req = d.request(Method::GET, "a", "", &[], t)?.build()?;
    assert_eq!(req.url().path(), "/dav/a");
    assert_eq!(req.headers()["authorization"], "Bearer example");
    Ok(())
}
