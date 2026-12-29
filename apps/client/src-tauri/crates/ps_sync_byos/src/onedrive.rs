//! Flat immutable objects under the app folder. The Graph bearer never follows
//! a redirect to a preauthenticated content or upload URL.
use crate::{
    Cloud, CloudObjectMissing, OneDrive, apply_network_config, default_network_config,
    read_cloud_response, safe_cloud_path, send_cloud_request,
};
use anyhow::{Context, Result, ensure};
use reqwest::{
    Url,
    blocking::{Client, RequestBuilder, Response},
    redirect::Policy,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Mutex, RwLock},
};

const GRAPH: &str = "https://graph.microsoft.com/v1.0";
const ROOT: &str = "https://graph.microsoft.com/v1.0/me/drive/special/approot";
type Refresh = Box<dyn Fn() -> Result<String> + Send + Sync>;
pub struct OneDriveRemote {
    client: Client,
    token: RwLock<String>,
    refresh: Option<Refresh>,
    writes: [Mutex<()>; 16],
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
            && url.domain().is_some_and(|d| [
                ".sharepoint.com",
                ".1drv.com",
                ".onedrive.com",
                ".storage.live.com",
                ".files.live.com",
                ".sharepoint-df.com"
            ]
            .iter()
            .any(|suffix| d.ends_with(suffix))),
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
        ensure!(!token.trim().is_empty());
        let client = apply_network_config(
            Client::builder().https_only(true).redirect(Policy::none()),
            &default_network_config(),
        )?
        .build()?;
        Ok(Self {
            client,
            token: RwLock::new(token),
            refresh,
            writes: std::array::from_fn(|_| Mutex::new(())),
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
                false,
            )?,
        )?;
        let q = &drive["quota"];
        ensure!(q["used"].is_u64(), "quota unavailable");
        Ok(json!({"usedBytes":q["used"],"totalBytes":q["total"],"remainingBytes":q["remaining"]}))
    }
    fn session(&self, path: &str, body: &[u8]) -> Result<()> {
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
    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        ensure!(safe_cloud_path(prefix));
        let mut next = Some(format!("{ROOT}/children?$select=name,file&$top=1000"));
        let mut keys = Vec::new();
        let mut seen = HashSet::new();
        while let Some(url) = next.take() {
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
                    && key.starts_with(prefix)
                {
                    keys.push(key)
                }
            }
            if let Some(link) = page.get("@odata.nextLink") {
                next = Some(link.as_str().context("invalid Graph page")?.to_owned())
            }
        }
        Ok(keys)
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
            let req = self
                .client
                .put(format!(
                    "{path}:/content?@microsoft.graph.conflictBehavior=fail"
                ))
                .header("If-None-Match", "*")
                .timeout(crate::transport::chunk_timeout())
                .body(body.to_vec());
            self.send(req, false)
                .and_then(|r| read_cloud_response(r, 1 << 20).map(|_| ()))
        };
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
    assert!(signed_url("https://tenant.sharepoint.com/content").is_ok());
}
