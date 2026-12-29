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

pub fn apply_network_config(
    builder: ClientBuilder,
    config: &NetworkConfig,
) -> Result<ClientBuilder> {
    let builder = match config.proxy_mode {
        ProxyMode::System => {
            // Use our 5-OS system proxy resolver first so Windows `https=127.0.0.1:7890`
            // (HTTP CONNECT, not TLS-to-proxy) and `socks=` -> `socks5h://` work reliably,
            // and Android/iOS/Linux snapshots apply transparently.
            let snapshot = crate::system_proxy::current_system_network_snapshot();
            if let Some(resolved) = crate::system_proxy::effective_system_proxy(&snapshot) {
                let proxy = crate::system_proxy::build_reqwest_proxy(
                    &resolved.url,
                    resolved.no_proxy.as_deref(),
                )?;
                builder.no_proxy().proxy(proxy)
            } else {
                // No explicit proxy detected (e.g. direct or TUN/VPN mode). Bypass hyper-util's
                // Windows parser while keeping macOS SystemConfiguration fallback intact.
                #[cfg(target_os = "macos")]
                {
                    builder
                }
                #[cfg(not(target_os = "macos"))]
                {
                    builder.no_proxy()
                }
            }
        }
        ProxyMode::Direct => builder.no_proxy(),
        ProxyMode::Custom => {
            let url = validate_proxy_url(config.proxy_url.as_deref().unwrap_or_default())?;
            let proxy = crate::system_proxy::build_reqwest_proxy(&url, None)?;
            builder.no_proxy().proxy(proxy)
        }
    };
    let (builder, connect, timeout, keepalive, idle) = if config.weak_network_mode {
        (builder.http1_only(), 20, 90, 20, 30)
    } else {
        (builder, 12, 45, 30, 45)
    };
    Ok(builder
        .connect_timeout(Duration::from_secs(connect))
        .timeout(Duration::from_secs(timeout))
        .tcp_keepalive(Duration::from_secs(keepalive))
        .pool_idle_timeout(Duration::from_secs(idle)))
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

pub fn object_limit(key: &str) -> usize {
    if key
        .strip_prefix("vault/books/")
        .and_then(|s| s.split_once('/'))
        .is_some_and(|(hash, index)| hash.len() == 64 && index.parse::<usize>().is_ok())
    {
        2 << 20
    } else {
        MAX_SEGMENT
    }
}
pub fn chunk_timeout() -> Duration {
    Duration::from_secs(if default_network_config().weak_network_mode {
        120
    } else {
        60
    })
}
pub fn quota_timeout() -> Duration {
    Duration::from_secs(if default_network_config().weak_network_mode {
        25
    } else {
        15
    })
}
pub fn probe_timeout() -> Duration {
    Duration::from_secs(if default_network_config().weak_network_mode {
        20
    } else {
        12
    })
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
    client: Client,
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
        let seconds = header.to_str().ok()?.trim().parse::<u64>().ok()?;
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

pub fn is_transient_transport_error(error: &reqwest::Error) -> bool {
    use std::error::Error;

    if error.is_builder() {
        return false;
    }
    transient_error_chain(
        error.source(),
        error.is_timeout() || error.is_connect() || error.is_body(),
    )
}

fn transient_error_chain(
    mut source: Option<&(dyn std::error::Error + 'static)>,
    mut transient: bool,
) -> bool {
    use io::ErrorKind;

    while let Some(cause) = source {
        let message = cause.to_string().to_ascii_lowercase();
        // Certificate validation failures are also reported as connect errors.
        if [
            "certificate",
            "unknownissuer",
            "unknown issuer",
            "certnotvalid",
        ]
        .iter()
        .any(|marker| message.contains(marker))
        {
            return false;
        }
        // Hyper can report a peer closing before the headers without an io::Error.
        transient |= message.contains("connection closed before message completed")
            || cause.downcast_ref::<io::Error>().is_some_and(|err| {
                matches!(
                    err.kind(),
                    ErrorKind::ConnectionReset
                        | ErrorKind::ConnectionAborted
                        | ErrorKind::BrokenPipe
                        | ErrorKind::UnexpectedEof
                        | ErrorKind::TimedOut
                        | ErrorKind::Interrupted
                        | ErrorKind::WouldBlock
                )
            });
        source = cause.source();
    }
    transient
}

pub fn send_cloud_request(request: RequestBuilder, idempotent: bool) -> Result<Response> {
    send_cloud_request_controlled(request, idempotent, None)
}

/// Retry repeatable requests only. An ambiguous create must never be replayed.
pub fn send_cloud_request_controlled(
    request: RequestBuilder,
    idempotent: bool,
    control: Option<&SyncControl>,
) -> Result<Response> {
    let control = control.cloned().or_else(current_active_control);
    let budget = if default_network_config().weak_network_mode {
        WEAK
    } else {
        NORMAL
    };
    let mut attempt = 0;
    loop {
        if let Some(control) = &control {
            control.check_cancelled()?;
        }
        let result = request
            .try_clone()
            .context("unrepeatable cloud request")?
            .send();
        let delay = match &result {
            Ok(response) => budget.response_retry_delay(
                response.status().as_u16(),
                idempotent,
                attempt,
                response.headers().get(reqwest::header::RETRY_AFTER),
            ),
            Err(e) if idempotent && is_transient_transport_error(e) => {
                budget.retry_delay(attempt, None)
            }
            _ => None,
        };
        let Some(delay) = delay else {
            return Ok(result.map_err(reqwest::Error::without_url)?);
        };
        drop(result);
        attempt += 1;
        let jitter = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos()
            % 180;
        sleep_cancellable(
            delay + Duration::from_millis(jitter.into()),
            control.as_ref(),
        )?;
    }
}

/// Require a successful status and enforce the limit even for chunked responses.
pub fn read_cloud_response(resp: Response, limit: usize) -> Result<Vec<u8>> {
    ensure!(
        resp.status().is_success() && resp.status() != reqwest::StatusCode::PARTIAL_CONTENT,
        "cloud HTTP {}",
        resp.status()
    );
    let mut b = Vec::new();
    resp.take(limit.saturating_add(1) as u64)
        .read_to_end(&mut b)?;
    ensure!(b.len() <= limit, "cloud response too large");
    Ok(b)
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
            let status = send_cloud_request(
                self.request(
                    Method::from_bytes(b"MKCOL")?,
                    path,
                    "",
                    &[],
                    OffsetDateTime::now_utc(),
                )?,
                true,
            )?
            .status();
            ensure!(
                status.is_success() || status.as_u16() == 405,
                "collection unavailable"
            );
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
            client: apply_network_config(Client::builder().https_only(true), config.borrow())?
                .redirect(Policy::none())
                .build()
                .map_err(reqwest::Error::without_url)?,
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
        Ok(request.timeout(probe_timeout()))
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
    let proxy = status == Some(407)
        || error.is_some_and(|e| {
            e.chain()
                .any(|cause| cause.to_string().to_ascii_lowercase().contains("proxy"))
        });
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
    let timeout = error
        .and_then(|e| e.downcast_ref::<reqwest::Error>())
        .is_some_and(reqwest::Error::is_timeout);
    let tls = error.is_some_and(|e| {
        e.chain().any(|cause| {
            let message = cause.to_string().to_ascii_lowercase();
            ["certificate", "tls", "ssl", "unknownissuer"]
                .iter()
                .any(|s| message.contains(s))
        })
    });
    let (error_code, detail) = match status {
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
        let response = send_cloud_request(
            self.request(Method::DELETE, key, "", &[], OffsetDateTime::now_utc())?,
            true,
        )?;
        ensure!(
            response.status().is_success() || response.status() == reqwest::StatusCode::NOT_FOUND,
            "delete failed: {}",
            response.status()
        );
        Ok(())
    }
    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!(body.len() <= object_limit(key));
        let response = send_cloud_request(
            self.request(Method::PUT, key, "", body, OffsetDateTime::now_utc())?
                .timeout(chunk_timeout()),
            true,
        )?;
        if response.status().as_u16() == 412 {
            ensure!(self.get(key)? == body, "cloud conflict");
        } else {
            ensure!(
                response.status().is_success(),
                "upload failed: {}",
                response.status()
            );
        }
        Ok(())
    }
    fn get(&self, key: &str) -> Result<Vec<u8>> {
        let response = send_cloud_request(
            self.request(Method::GET, key, "", &[], OffsetDateTime::now_utc())?
                .timeout(chunk_timeout()),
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
            let response = send_cloud_request(req, true)?;
            if !s3
                && prefix.starts_with("vault/books/")
                && response.status() == reqwest::StatusCode::NOT_FOUND
            {
                return Ok(Vec::new());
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
    config.proxy_url = Some("http://[::1]:7890".into());
    remote(&config)?;
    drive(&config)?;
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
    assert_eq!(probe.timeout(), Some(&probe_timeout()));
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
    assert_eq!(probe.timeout(), Some(&probe_timeout()));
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
