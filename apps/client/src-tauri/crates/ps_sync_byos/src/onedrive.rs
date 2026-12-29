//! Flat immutable objects under the app folder. The Graph bearer never follows
//! a redirect to a preauthenticated content or upload URL.
use crate::{
    Cloud, CloudObjectMissing, NetworkConfig, OneDrive, apply_network_config,
    current_active_control, default_network_config, proxy_failure, read_cloud_response,
    safe_cloud_path, send_cloud_request,
};
use anyhow::{Context, Result, ensure};
use reqwest::{
    StatusCode, Url,
    blocking::{Client, RequestBuilder, Response},
    redirect::Policy,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Mutex, RwLock},
    time::{Duration, Instant},
};

const GRAPH: &str = "https://graph.microsoft.com/v1.0";
const ROOT: &str = "https://graph.microsoft.com/v1.0/me/drive/special/approot";
const LISTING_CACHE_TTL: Duration = Duration::from_secs(12);
type Refresh = Box<dyn Fn() -> Result<String> + Send + Sync>;
pub struct OneDriveRemote {
    client: Client,
    token: RwLock<String>,
    refresh: Option<Refresh>,
    writes: [Mutex<()>; 16],
    listing_cache: RwLock<Option<(Instant, Vec<String>)>>,
}
fn object_name(key: &str) -> Result<String> {
    ensure!(
        key.starts_with("vault/")
            && safe_cloud_path(key)
            && !key.ends_with('/')
            && !key.contains("//"),
        "invalid OneDrive key"
    );
    // OneDrive names are case insensitive. Escape uppercase as well as separators.
    let mut name = String::from("ps-");
    for c in key.chars() {
        match c {
            '/' => name.push('~'),
            'A'..='Z' => {
                name.push('!');
                name.push(c.to_ascii_lowercase());
            }
            _ => name.push(c),
        }
    }
    ensure!(name.len() <= 255);
    Ok(name)
}
fn decode_name(name: &str) -> Option<String> {
    let mut key = String::new();
    let mut chars = name.strip_prefix("ps-")?.chars();
    while let Some(c) = chars.next() {
        key.push(match c {
            '~' => '/',
            '!' => chars.next()?.to_ascii_uppercase(),
            _ => c,
        });
    }
    (object_name(&key).ok()?.as_str() == name).then_some(key)
}
fn signed_url(raw: &str) -> Result<Url> {
    let url = Url::parse(raw)?;
    ensure!(
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.domain().is_some_and(|d| {
                let d = d.to_ascii_lowercase();
                [
                    ".microsoftpersonalcontent.com",
                    ".svc.ms",
                    ".sharepoint.com",
                    ".sharepoint-df.com",
                    ".1drv.com",
                    ".onedrive.com",
                    ".storage.live.com",
                    ".files.live.com",
                    ".livefilestore.com",
                ]
                .iter()
                .any(|suffix| d.len() > suffix.len() && d.ends_with(suffix))
            }),
        "invalid OneDrive content host"
    );
    Ok(url)
}
fn parse(response: Response) -> Result<Value> {
    Ok(serde_json::from_slice(&read_cloud_response(
        response,
        4 << 20,
    )?)?)
}
impl OneDriveRemote {
    pub fn new(token: String, refresh: Option<Refresh>) -> Result<Self> {
        Self::new_with_network(token, refresh, default_network_config())
    }

    pub fn new_with_network(
        token: String,
        refresh: Option<Refresh>,
        config: impl std::borrow::Borrow<NetworkConfig>,
    ) -> Result<Self> {
        ensure!(!token.trim().is_empty(), "missing OneDrive access token");
        let client = apply_network_config(
            Client::builder().https_only(true).redirect(Policy::none()),
            config.borrow(),
        )?
        .build()
        .map_err(reqwest::Error::without_url)?;
        Ok(Self {
            client,
            token: RwLock::new(token),
            refresh,
            writes: std::array::from_fn(|_| Mutex::new(())),
            listing_cache: RwLock::new(None),
        })
    }

    fn invalidate_listing_cache(&self) {
        *self
            .listing_cache
            .write()
            .unwrap_or_else(|p| p.into_inner()) = None;
    }

    fn fetch_all_keys(&self) -> Result<Vec<String>> {
        let mut next = Some(format!("{ROOT}/children?$select=name,file&$top=1000"));
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        while let Some(url) = next.take() {
            if let Some(control) = current_active_control() {
                control.check_cancelled()?;
            }
            ensure!(
                url.starts_with("https://graph.microsoft.com/v1.0/")
                    && seen.len() < 256
                    && seen.insert(url.clone()),
                "invalid Graph pagination"
            );
            let page = parse(self.send(self.client.get(url), true)?)?;
            for item in page["value"].as_array().context("Graph listing")? {
                if item["file"].is_object()
                    && let Some(key) = item["name"].as_str().and_then(decode_name)
                {
                    keys.push(key);
                }
            }
            if let Some(link) = page.get("@odata.nextLink") {
                next = Some(link.as_str().context("invalid Graph page")?.to_owned());
            }
        }
        keys.sort_unstable();
        keys.dedup();
        Ok(keys)
    }

    pub fn test_connection(&self) -> Result<String> {
        let started = Instant::now();
        self.root()
            .map_err(|error| match proxy_failure(started, None, Some(&error)) {
                Some(failure) => failure.into(),
                None => error,
            })
    }
    fn send(&self, req: RequestBuilder, repeatable: bool) -> Result<Response> {
        let token = self.token.read().unwrap_or_else(|p| p.into_inner()).clone();
        let res = send_cloud_request(
            req.try_clone().context("request")?.bearer_auth(&token),
            repeatable,
        )?;
        if res.status() != 401 {
            return Ok(res);
        }
        let Some(refresh) = &self.refresh else {
            return Ok(res);
        };
        drop(res);
        let fresh = {
            let mut current = self.token.write().unwrap_or_else(|p| p.into_inner());
            if *current == token {
                *current = refresh()?
            }
            current.clone()
        };
        send_cloud_request(req.bearer_auth(fresh), repeatable)
    }
    pub fn root(&self) -> Result<String> {
        let item = parse(self.send(self.client.get(ROOT), true)?)?;
        Ok(item["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("missing app folder")?
            .to_owned())
    }
    pub fn profile(&self) -> Result<Value> {
        parse(self.send(
            self.client.get(format!(
                "{GRAPH}/me?$select=id,displayName,mail,userPrincipalName"
            )),
            true,
        )?)
    }
    pub fn quota(&self) -> Result<Value> {
        let drive = parse(
            self.send(
                self.client
                    .get(format!("{GRAPH}/me/drive?select=quota"))
                    .timeout(crate::transport::quota_timeout()),
                true,
            )?,
        )?;
        let q = &drive["quota"];
        let used = q["used"].as_u64().context("quota unavailable")?;
        let total = q["total"].as_u64().filter(|&n| n > 0);
        let remaining = q["remaining"]
            .as_u64()
            .or_else(|| total.map(|t| t.saturating_sub(used)));
        Ok(json!({"usedBytes": used, "totalBytes": total, "remainingBytes": remaining}))
    }
    fn session(&self, path: &str, body: &[u8]) -> Result<()> {
        if let Some(control) = current_active_control() {
            control.check_cancelled()?;
        }
        let response = self.send(
            self.client
                .post(format!("{path}:/createUploadSession"))
                .json(&json!({"item":{"@microsoft.graph.conflictBehavior":"fail"}})),
            false,
        )?;
        let session = parse(response)?;
        let url = signed_url(session["uploadUrl"].as_str().context("upload URL")?)?;
        let mut offset = 0;
        for bytes in body.chunks(320 * 1024) {
            if let Some(control) = current_active_control() {
                control.check_cancelled()?;
            }
            let next = offset + bytes.len();
            let request = self
                .client
                .put(url.clone())
                .timeout(crate::transport::chunk_timeout())
                .header(
                    "Content-Range",
                    format!("bytes {offset}-{}/{}", next - 1, body.len()),
                )
                .body(bytes.to_vec());
            let response = send_cloud_request(request, true)?;
            let status = response.status().as_u16();
            ensure!(
                if next == body.len() {
                    matches!(status, 200 | 201)
                } else {
                    status == 202
                },
                "cloud HTTP {status}"
            );
            offset = next;
        }
        Ok(())
    }
}
impl OneDrive for OneDriveRemote {
    fn app_folder(&self) -> &str {
        ROOT
    }
}
impl Cloud for OneDriveRemote {
    fn needs_prune_guard(&self) -> bool {
        true
    }
    fn has_new_barrier(&self, hash: &str) -> Result<bool> {
        // Always bypass the short-lived listing cache for destructive barrier checks.
        self.invalidate_listing_cache();
        let prefix = format!("vault/book-deletions/{hash}.");
        Ok(self.list(&prefix)?.iter().any(|k| {
            k.strip_prefix(&prefix)
                .is_some_and(crate::originals::active_barrier)
        }))
    }
    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        ensure!(safe_cloud_path(prefix));
        // Freshness-sensitive prefixes (deletions / journals) always refresh;
        // book-chunk prefix listings reuse a short-lived snapshot to avoid O(N^2)
        // full approot scans during audit and multi-book sync.
        let can_use_cache = prefix.starts_with("vault/books/");
        if can_use_cache
            && let Some((fetched_at, cached)) = self
                .listing_cache
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
            && fetched_at.elapsed() < LISTING_CACHE_TTL
        {
            return Ok(cached
                .iter()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect());
        }
        let all = self.fetch_all_keys()?;
        let filtered: Vec<String> = all
            .iter()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect();
        *self
            .listing_cache
            .write()
            .unwrap_or_else(|p| p.into_inner()) = Some((Instant::now(), all));
        Ok(filtered)
    }
    fn get(&self, key: &str) -> Result<Vec<u8>> {
        let name = object_name(key)?;
        let mut res = self.send(
            self.client
                .get(format!("{ROOT}:/{name}:/content"))
                .timeout(crate::transport::chunk_timeout()),
            true,
        )?;
        if res.status() == 404 {
            return Err(CloudObjectMissing.into());
        }
        if res.status().is_redirection() {
            let url = signed_url(
                res.headers()
                    .get("location")
                    .context("content URL")?
                    .to_str()?,
            )?;
            res = send_cloud_request(
                self.client
                    .get(url)
                    .timeout(crate::transport::chunk_timeout()),
                true,
            )?;
        }
        read_cloud_response(res, crate::transport::object_limit(key))
    }
    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!(body.len() <= crate::transport::object_limit(key));
        let name = object_name(key)?;
        let index =
            name.bytes().fold(0usize, |a, b| a.wrapping_add(b as usize)) % self.writes.len();
        let _guard = self.writes[index].lock().unwrap_or_else(|p| p.into_inner());
        let path = format!("{ROOT}:/{name}");
        let result = if body.len() > 1024 * 1024 {
            self.session(&path, body)
        } else {
            let url = format!("{path}:/content?@microsoft.graph.conflictBehavior=fail");
            let req = self
                .client
                .put(&url)
                .header("If-None-Match", "*")
                .timeout(crate::transport::chunk_timeout())
                .body(body.to_vec());
            let first = self.send(req, false)?;
            // Some consumer OneDrive endpoints reject combining `If-None-Match: *`
            // with `conflictBehavior=fail` with HTTP 400. Retry once with
            // `conflictBehavior=fail` alone (preserving conflict protection).
            let response = if first.status() == StatusCode::BAD_REQUEST {
                drop(first);
                let retry_req = self
                    .client
                    .put(&url)
                    .timeout(crate::transport::chunk_timeout())
                    .body(body.to_vec());
                self.send(retry_req, false)?
            } else {
                first
            };
            read_cloud_response(response, 1 << 20).map(|_| ())
        };
        self.invalidate_listing_cache();
        if let Err(e) = result {
            if self.get(key).is_ok_and(|data| data == body) {
                return Ok(());
            }
            return Err(e);
        }
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<()> {
        let name = object_name(key)?;
        let res = self.send(self.client.delete(format!("{ROOT}:/{name}")), true)?;
        self.invalidate_listing_cache();
        ensure!(
            res.status().is_success() || res.status() == 404,
            "cloud HTTP {}",
            res.status()
        );
        Ok(())
    }
}

#[test]
fn graph_names_and_preauthenticated_urls_are_bounded() {
    for key in ["vault/books/a/0", "vault/journals/Ab-Z/01.ndjson"] {
        assert_eq!(
            decode_name(&object_name(key).unwrap()).as_deref(),
            Some(key)
        );
    }
    assert!(object_name("vault/../secret").is_err());
    assert!(signed_url("https://x.sharepoint.com.evil.example/content").is_err());
    assert!(signed_url("https://evilmicrosoftpersonalcontent.com/content").is_err());
    assert!(signed_url("https://microsoftpersonalcontent.com/content").is_err());
    assert!(signed_url("https://tenant.sharepoint.com/content").is_ok());
    assert!(signed_url("https://my.microsoftpersonalcontent.com/personal/abc/download").is_ok());
    assert!(signed_url("https://public.bn.files.1drv.com/y4m/content").is_ok());
    assert!(signed_url("https://asia-001.azure-apim.svc.ms/upload").is_ok());
}
