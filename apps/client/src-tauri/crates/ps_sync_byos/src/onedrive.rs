//! Flat immutable objects under the app folder. The Graph bearer never follows
//! a redirect to a preauthenticated content or upload URL.
use crate::{
    Cloud, CloudObjectMissing, NetworkConfig, OneDrive, SyncCancelled, current_active_control,
    default_network_config, proxy_failure, read_cloud_response, safe_cloud_path,
    transport::{CloudClient, status_error},
};
use anyhow::{Context, Result, ensure};
use reqwest::{
    StatusCode, Url,
    blocking::{RequestBuilder, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Mutex, OnceLock, RwLock},
    time::{Duration, Instant},
};

const GRAPH: &str = "https://graph.microsoft.com/v1.0";
const ROOT: &str = "https://graph.microsoft.com/v1.0/me/drive/special/approot";
const LISTING_CACHE_TTL: Duration = Duration::from_secs(12);
type Refresh = Box<dyn Fn() -> Result<String> + Send + Sync>;

struct AppFolder {
    id: String,
    url: String,
}

impl AppFolder {
    fn object(&self, name: &str) -> String {
        format!("{}:/{name}", self.url)
    }

    fn is_listing(&self, url: &str) -> bool {
        url.split('?').next() == Some(&format!("{}/children", self.url))
    }
}

pub struct OneDriveRemote {
    client: CloudClient,
    folder: OnceLock<AppFolder>,
    token: RwLock<String>,
    refresh: Option<Refresh>,
    writes: [Mutex<()>; 16],
    listing_cache: RwLock<Option<(Instant, Vec<String>)>>,
}
// The legacy ps- escape doubles uppercase letters. For overflowing journal
// paths only, encode eight ID characters in nine case-insensitive digits.
// Six more 12-digit words hold epoch, sequence and the full SHA-256 digest.
// Worst case: 3 + 20*9 + 6*12 = 255 ASCII bytes. Preserve the actual stream
// identity, including across the point where a sequence gains another digit.
const DEVICE: &[u8; 64] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const DIGITS: &[u8; 42] = b"0123456789abcdefghijklmnopqrstuvwxyz-_!~()";

fn encode_word(mut value: u64, width: usize) -> String {
    let mut digits = vec![b'0'; width];
    for digit in digits.iter_mut().rev() {
        *digit = DIGITS[(value % 42) as usize];
        value /= 42;
    }
    debug_assert_eq!(value, 0);
    digits.into_iter().map(char::from).collect()
}

fn decode_word(digits: &[u8]) -> Option<u64> {
    digits.iter().try_fold(0u64, |value, digit| {
        let n = DIGITS.iter().position(|v| v == digit)?;
        value.checked_mul(42)?.checked_add(n as u64)
    })
}

fn compact_journal(key: &str) -> Option<String> {
    let (device, file) = key.strip_prefix("vault/journals/")?.split_once('/')?;
    if !crate::valid_id(device) || file.contains('/') {
        return None;
    }
    let mut packed = String::new();
    for block in device.as_bytes().chunks(8) {
        // Digits 1..=64 distinguish a short final block from leading zeroes.
        let mut word = 0u64;
        for byte in block {
            word = word * 64 + DEVICE.iter().position(|v| v == byte)? as u64 + 1;
        }
        packed.push_str(&encode_word(word, 9));
    }
    // Keep short, nonstandard legacy journal leaves reversible as well.
    if 4 + packed.len() + file.len() <= 255 && !file.bytes().any(|b| b.is_ascii_uppercase()) {
        return Some(format!("pj.{packed}.{file}"));
    }
    let mut fields = file.strip_suffix(".ndjson")?.split('-');
    let epoch = fields.next()?;
    let seq = fields.next()?;
    let hash = fields.next()?;
    if fields.next().is_some() || !crate::valid_digest(hash) {
        return None;
    }
    for field in [epoch, seq] {
        let value = field.parse::<u64>().ok()?;
        if value == 0 || value.to_string() != field {
            return None;
        }
        packed.push_str(&encode_word(value, 12));
    }
    for start in (0..64).step_by(16) {
        packed.push_str(&encode_word(
            u64::from_str_radix(&hash[start..start + 16], 16).ok()?,
            12,
        ));
    }
    Some(format!("pj-{packed}"))
}

fn expand_journal(name: &str) -> Option<String> {
    let (packed, file) = if let Some(encoded) = name.strip_prefix("pj-") {
        let (id, words) = encoded.split_at(encoded.len().checked_sub(72)?);
        let mut words = words
            .as_bytes()
            .as_chunks::<12>()
            .0
            .iter()
            .map(|chunk| decode_word(chunk));
        let epoch = words.next()??;
        let seq = words.next()??;
        let mut hash = String::new();
        for word in words {
            hash.push_str(&format!("{:016x}", word?));
        }
        (id, format!("{epoch}-{seq}-{hash}.ndjson"))
    } else {
        let (id, file) = name.strip_prefix("pj.")?.split_once('.')?;
        (id, file.to_owned())
    };
    if packed.is_empty() || packed.len() % 9 != 0 {
        return None;
    }
    let mut device = String::new();
    for digits in packed.as_bytes().as_chunks::<9>().0 {
        let mut value = decode_word(digits)?;
        let mut block = Vec::with_capacity(8);
        while value != 0 {
            value -= 1;
            block.push(DEVICE[(value % 64) as usize] as char);
            value /= 64;
        }
        device.extend(block.into_iter().rev());
    }
    Some(format!("vault/journals/{device}/{file}"))
}

fn object_name(key: &str) -> Result<String> {
    ensure!(
        key.len() <= 512
            && key.starts_with("vault/")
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
    if name.len() > 255 {
        name = compact_journal(key).context("OneDrive filename too long")?;
    }
    ensure!(name.len() <= 255, "OneDrive filename too long");
    Ok(name)
}
fn decode_name(name: &str) -> Option<String> {
    if name.len() > 255 || !name.is_ascii() {
        return None;
    }
    if name.starts_with("pj") {
        let key = expand_journal(name)?;
        return (object_name(&key).ok()? == name).then_some(key);
    }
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
    ensure!(
        !raw.chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\'),
        "invalid OneDrive content URL"
    );
    let url = Url::parse(raw)?;
    ensure!(
        raw.split_once("://").is_some_and(|(_, rest)| !rest
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default()
            .contains('@'))
            && url.fragment().is_none()
            && url.scheme() == "https"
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
fn reconcile_upload(
    result: Result<()>,
    body: &[u8],
    lookup: impl FnOnce() -> Result<Vec<u8>>,
) -> Result<()> {
    let Err(error) = result else { return Ok(()) };
    // A server cooldown also forbids the reconciliation GET. Leave it to
    // the scheduler instead of issuing another request against the same quota.
    if error.is::<SyncCancelled>()
        || crate::ByosFailure::retry_after_seconds(&error).is_some_and(|s| s > 0)
    {
        return Err(error);
    }
    if let Some(control) = current_active_control() {
        control.check_cancelled()?;
    }
    match lookup() {
        Ok(existing) if existing == body => Ok(()),
        Ok(_) => anyhow::bail!("cloud conflict"),
        Err(e)
            if e.is::<SyncCancelled>() || crate::ByosFailure::retry_after_seconds(&e).is_some() =>
        {
            Err(e)
        }
        Err(_) => Err(error),
    }
}

fn checked_credential(value: String) -> Result<String> {
    ensure!(!value.trim().is_empty(), "missing OneDrive access token");
    Ok(value)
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
        let token = checked_credential(token)?;
        let client = CloudClient::new(config.borrow())?;
        Ok(Self {
            client,
            folder: OnceLock::new(),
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
        let folder = self.folder()?;
        let mut next = Some(format!(
            "{}/children?$select=name,file&$top=1000",
            folder.url
        ));
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        while let Some(url) = next.take() {
            if let Some(control) = current_active_control() {
                control.check_cancelled()?;
            }
            ensure!(
                folder.is_listing(&url) && seen.len() < 256 && seen.insert(url.clone()),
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
        let res = self.client.send(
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
                *current = checked_credential(refresh()?)?;
            }
            current.clone()
        };
        self.client.send(req.bearer_auth(fresh), repeatable)
    }
    pub fn root(&self) -> Result<String> {
        Ok(self.folder()?.id.clone())
    }

    // special/approot can be reassigned. Resolve it only for discovery, then
    // address all objects and listing pages by the checkpoint's driveItem ID.
    fn folder(&self) -> Result<&AppFolder> {
        if let Some(folder) = self.folder.get() {
            return Ok(folder);
        }
        let item = parse(self.send(self.client.get(ROOT), true)?)?;
        self.bind_folder(item["id"].as_str().context("missing app folder")?)
    }

    fn bind_folder(&self, id: &str) -> Result<&AppFolder> {
        ensure!(
            !matches!(id, "" | "." | "..")
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!-_.".contains(&b)),
            "missing app folder"
        );
        let folder = self.folder.get_or_init(|| AppFolder {
            id: id.to_owned(),
            url: format!("{GRAPH}/me/drive/items/{id}"),
        });
        ensure!(folder.id == id, "root_missing");
        Ok(folder)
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
                    .timeout(self.client.config().quota_timeout()),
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
    fn small_upload(&self, path: &str, body: &[u8]) -> Result<()> {
        let url = format!("{path}:/content?@microsoft.graph.conflictBehavior=fail");
        let request = || {
            self.client
                .put(&url)
                .timeout(self.client.config().chunk_timeout())
                .body(body.to_vec())
        };
        let first = self.send(request().header("If-None-Match", "*"), false)?;
        // Only a definite rejection permits the compatibility attempt. Both
        // transport errors return to put_new for an exact-name reconciliation.
        let response = if first.status() == StatusCode::BAD_REQUEST {
            drop(first);
            self.send(request(), false)?
        } else {
            first
        };
        read_cloud_response(response, 1 << 20).map(|_| ())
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
                .timeout(self.client.config().chunk_timeout())
                .header(
                    "Content-Range",
                    format!("bytes {offset}-{}/{}", next - 1, body.len()),
                )
                .body(bytes.to_vec());
            let response = self.client.send(request, true)?;
            let status = response.status().as_u16();
            let accepted = if next == body.len() {
                matches!(status, 200 | 201)
            } else {
                status == 202
            };
            if !accepted {
                return Err(status_error(&response));
            }
            offset = next;
        }
        Ok(())
    }
}
impl OneDrive for OneDriveRemote {
    fn app_folder(&self) -> &str {
        self.folder.get().map_or(ROOT, |folder| &folder.url)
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
        let path = self.folder()?.object(&name);
        let mut res = self.send(
            self.client
                .get(format!("{path}:/content"))
                .timeout(self.client.config().chunk_timeout()),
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
            res = self.client.send(
                self.client
                    .get(url)
                    .timeout(self.client.config().chunk_timeout()),
                true,
            )?;
        }
        if res.status() != StatusCode::OK {
            return Err(status_error(&res));
        }
        read_cloud_response(res, crate::transport::object_limit(key))
    }
    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!(body.len() <= crate::transport::object_limit(key));
        let name = object_name(key)?;
        let index =
            name.bytes().fold(0usize, |a, b| a.wrapping_add(b as usize)) % self.writes.len();
        let _guard = self.writes[index].lock().unwrap_or_else(|p| p.into_inner());
        let path = self.folder()?.object(&name);
        let result = if body.len() > 1024 * 1024 {
            self.session(&path, body)
        } else {
            self.small_upload(&path, body)
        };
        self.invalidate_listing_cache();
        reconcile_upload(result, body, || self.get(key))
    }
    fn delete(&self, key: &str) -> Result<()> {
        let name = object_name(key)?;
        let path = self.folder()?.object(&name);
        let res = self.send(self.client.delete(path), true)?;
        self.invalidate_listing_cache();
        if !res.status().is_success() && res.status() != 404 {
            return Err(status_error(&res));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attempt_pins_onedrive_objects_and_pages_to_the_checkpoint_folder() -> Result<()> {
        let drive = OneDriveRemote::new("test".into(), None)?;
        for invalid in ["", "..", "a/b", "a?b", "a%2fb"] {
            assert!(drive.bind_folder(invalid).is_err());
        }
        let id = "drive!123";
        drive.bind_folder(id)?;
        assert!(drive.bind_folder("replacement").is_err());
        assert_eq!(drive.root()?, id);
        let folder = drive.folder()?;
        let base = format!("{GRAPH}/me/drive/items/{id}");
        assert_eq!(drive.app_folder(), base);
        assert_eq!(folder.object("ps-x"), format!("{base}:/ps-x"));
        assert!(folder.is_listing(&format!("{base}/children?$skiptoken=next")));
        assert!(!folder.is_listing(&format!("{ROOT}/children?$skiptoken=next")));
        assert!(!folder.is_listing(&format!("{GRAPH}/me/drive/items/other/children")));
        Ok(())
    }

    #[test]
    fn maximum_journal_names_are_lowercase_and_reversible() -> Result<()> {
        for device in [
            "Z".repeat(160),
            "_-Ab09".repeat(26),
            "-".repeat(160),
            "a".repeat(159),
        ] {
            for leaf in [
                format!("{}-{}-{}.ndjson", u64::MAX, u64::MAX, "f".repeat(64)),
                format!("1-1-{}.ndjson", "0".repeat(64)),
                "01.ndjson".to_owned(),
            ] {
                let key = format!("vault/journals/{device}/{leaf}");
                let name = object_name(&key)?;
                assert!(name.len() <= 255);
                assert_eq!(name, name.to_ascii_lowercase());
                assert_eq!(decode_name(&name).as_deref(), Some(key.as_str()));
            }
        }
        assert_eq!(
            decode_name("ps-vault~journals~!ab-!z~01.ndjson").as_deref(),
            Some("vault/journals/Ab-Z/01.ndjson")
        );
        assert!(object_name(&format!("vault/journals/{}/01.ndjson", "A".repeat(161))).is_err());
        for bad in ["pj-", "pj.0.x", "pj-中", &format!("pj-{}", ")".repeat(252))] {
            assert!(decode_name(bad).is_none());
        }
        Ok(())
    }

    #[test]
    fn upload_cooldown_prevents_lookup_and_lookup_cooldown_is_preserved() {
        let cooldown = || {
            anyhow::Error::new(crate::drive::DriveHttpError {
                code: "rate_limited",
                status: 429,
                retry_after: Some(20),
            })
        };
        let error =
            reconcile_upload(Err(cooldown()), b"", || panic!("unexpected GET")).unwrap_err();
        assert_eq!(crate::ByosFailure::retry_after_seconds(&error), Some(20));
        let error = reconcile_upload(Err(anyhow::anyhow!("lost reply")), b"", || Err(cooldown()))
            .unwrap_err();
        assert_eq!(crate::ByosFailure::retry_after_seconds(&error), Some(20));
    }

    #[test]
    fn lost_acknowledgement_requires_exact_bytes_and_respects_cancellation() -> Result<()> {
        let lost = || Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into());
        reconcile_upload(lost(), b"data", || Ok(b"data".to_vec()))?;
        let mismatch = reconcile_upload(lost(), b"data", || Ok(b"date".to_vec())).unwrap_err();
        assert_eq!(mismatch.to_string(), "cloud conflict");
        let missing =
            reconcile_upload(lost(), b"data", || Err(CloudObjectMissing.into())).unwrap_err();
        assert!(missing.is::<std::io::Error>());
        let cancelled =
            reconcile_upload(Err(SyncCancelled.into()), b"", || panic!("unexpected read"));
        assert!(cancelled.unwrap_err().is::<SyncCancelled>());
        reconcile_upload(Ok(()), b"", || panic!("unexpected read"))?;
        Ok(())
    }

    #[test]
    fn refresh_and_redirect_validation_precede_use() {
        assert!(checked_credential("  \t ".to_owned()).is_err());
        for bad in [
            "http://tenant.sharepoint.com/file",
            "https://tenant.sharepoint.com:8080/file",
            "https://tenant.sharepoint.com/file#fragment",
            "https://tenant.sharepoint.com/\nfile",
        ] {
            assert!(signed_url(bad).is_err());
        }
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
