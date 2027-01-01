use super::*;
use reqwest::{Url, blocking::Client};
use std::{
    io::Read,
    net::{IpAddr, ToSocketAddrs},
    time::Duration,
};

pub fn presets() -> Value {
    json!([
        {"id":"openai","baseUrl":"https://api.openai.com/v1","model":"gpt-4.1-mini"},
        {"id":"deepseek","baseUrl":"https://api.deepseek.com/v1","model":"deepseek-chat"},
        {"id":"gemini","baseUrl":"https://generativelanguage.googleapis.com/v1beta","protocol":"gemini","model":"gemini-2.5-flash"},
        {"id":"ollama","baseUrl":"http://localhost:11434/v1","model":"llama3.2","allowLocal":true},
        {"id":"openrouter","baseUrl":"https://openrouter.ai/api/v1","model":"openai/gpt-4o-mini"},
        {"id":"anthropic","protocol":"anthropic","baseUrl":"https://api.anthropic.com","model":"claude-sonnet-4-5"},
        {"id":"siliconflow","baseUrl":"https://api.siliconflow.cn/v1","model":"Qwen/Qwen2.5-7B-Instruct"},
        {"id":"custom","baseUrl":"","model":""},
        {"id":"deepl-free","protocol":"deepl","baseUrl":"https://api-free.deepl.com"},
        {"id":"deepl-pro","protocol":"deepl","baseUrl":"https://api.deepl.com"}
    ])
}
pub(super) fn concurrency() -> usize {
    if cfg!(any(target_os = "ios", target_os = "android")) {
        2
    } else {
        3
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub temperature: f32,
    #[serde(default = "concurrency")]
    pub concurrency: usize,
    pub target_language: String,
    #[serde(default)]
    pub allow_local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<Value>,
}

pub(super) fn proxy_intent(profile: &Profile) -> Result<Option<ps_sync_byos::NetworkConfig>> {
    use ps_sync_byos::extensions::translation::{PortableProxyPreference, RuntimeProxy};
    use ps_sync_byos::{NetworkConfig, ProxyMode};
    let Some(value) = &profile.proxy else {
        return Ok(None);
    };
    let legacy;
    let value = if value.is_string() {
        legacy = PortableProxyPreference::from_runtime(value)?.runtime();
        &legacy
    } else {
        value
    };
    let (proxy_mode, proxy_url, weak_network_mode) = match RuntimeProxy::parse(value)? {
        RuntimeProxy::Inherit => return Ok(None),
        RuntimeProxy::Direct(weak) => (ProxyMode::Direct, None, weak),
        RuntimeProxy::System(weak) => (ProxyMode::System, None, weak),
        RuntimeProxy::Custom(raw, weak) => {
            let url =
                ps_sync_byos::validate_proxy_url(&raw).map_err(|_| anyhow!("invalid_proxy"))?;
            (ProxyMode::Custom, Some(url), weak)
        }
    };
    Ok(Some(NetworkConfig {
        proxy_mode,
        proxy_url,
        weak_network_mode,
    }))
}

pub fn resolve_translation_network(profile: &Profile) -> Result<ps_sync_byos::NetworkConfig> {
    Ok(proxy_intent(profile)?.unwrap_or_else(crate::sync::management::updater_config))
}

impl Profile {
    fn base(&self) -> Result<Url> {
        ensure!(
            !self.id.is_empty()
                && self.id.len() <= 96
                && self
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                && (1..=4).contains(&self.concurrency)
                && (0.0..=2.0).contains(&self.temperature)
                && valid_language(&self.target_language),
            "invalid_profile"
        );
        let mut url = Url::parse(self.base_url.trim()).map_err(|_| anyhow!("invalid_endpoint"))?;
        let host = url.host_str().context("invalid_endpoint")?;
        let ip = host
            .trim_matches(['[', ']'])
            .parse::<IpAddr>()
            .ok()
            .map(|i| i.to_canonical());
        ensure!(
            url.query().is_none()
                && url.fragment().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && matches!(url.scheme(), "http" | "https")
                && !matches!(
                    host.trim_end_matches('.'),
                    "metadata.google.internal" | "metadata"
                )
                && ip.is_none_or(|v| !v.is_multicast()
                    && !v.is_unspecified()
                    && match v {
                        IpAddr::V4(a) => !a.is_link_local(),
                        IpAddr::V6(a) => !a.is_unicast_link_local(),
                    })
                && (self.allow_local || loopback(&url) || crate::updater::public_https(&url)),
            "invalid_endpoint"
        );
        let path = url.path().trim_end_matches('/');
        let (suffix, default) = match self.protocol.as_str() {
            "openai" | "openai-compatible" => ("/chat/completions", "/v1"),
            "anthropic" => ("/messages", "/v1"),
            "gemini" => ("/models", "/v1beta"),
            "deepl" => ("/translate", "/v2"),
            _ => bail!("invalid_profile"),
        };
        let path = if path.is_empty() {
            default
        } else if self.protocol == "gemini" && path.contains("/models/") {
            path.split_once("/models/").unwrap().0
        } else {
            path.strip_suffix(suffix)
                .or_else(|| path.strip_suffix("/models"))
                .unwrap_or(path)
        };
        let path = path.to_owned();
        url.set_path(&path);
        Ok(url)
    }
    pub(super) fn endpoint(&self) -> Result<Url> {
        let mut url = self.base()?;
        ensure!(
            self.protocol == "deepl" || !self.model.trim().is_empty(),
            "invalid_profile"
        );
        let suffix = match self.protocol.as_str() {
            "anthropic" => "messages".into(),
            "deepl" => "translate".into(),
            "gemini" => {
                let m = self.model.trim_start_matches("models/");
                ensure!(
                    !m.is_empty()
                        && m.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
                    "invalid_profile"
                );
                format!("models/{m}:generateContent")
            }
            _ => "chat/completions".to_string(),
        };
        url.set_path(&format!("{}/{suffix}", url.path().trim_end_matches('/')));
        Ok(url)
    }
    pub(super) fn models_url(&self) -> Result<Url> {
        let mut url = self.base()?;
        url.set_path(&format!("{}/models", url.path().trim_end_matches('/')));
        Ok(url)
    }
    pub(crate) fn same_origin(&self, other: &Self) -> bool {
        matches!((self.base(),other.base()),(Ok(a),Ok(b)) if a.origin()==b.origin())
    }
    pub(crate) fn slot(&self) -> String {
        // Preserve existing vault slot names, including pre-normalization URLs.
        format!(
            "translation-{}-{:x}",
            self.id,
            Sha256::digest(self.base_url.as_bytes())
        )
    }
    pub(super) fn request(&self, text: &str, target: &str) -> Value {
        let prompt = self.system_prompt.replace("{target}", target);
        let system = format!(
            "Translate the following passage into {target}. Return only its translation.\n{prompt}"
        );
        match self.protocol.as_str() {
            "deepl" => {
                let lang = match target {
                    "zh-CN" => "ZH-HANS".into(),
                    "zh-TW" => "ZH-HANT".into(),
                    _ => target.to_ascii_uppercase(),
                };
                json!({"text":[text],"target_lang":lang})
            }
            "anthropic" => {
                json!({"model":self.model,"system":system,"max_tokens":4096,"temperature":self.temperature.min(1.0),
                "messages":[{"role":"user","content":text}]})
            }
            "gemini" => {
                json!({"systemInstruction":{"parts":[{"text":system}]},"contents":[{"role":"user","parts":[{"text":text}]}],"generationConfig":{"temperature":self.temperature}})
            }
            _ => {
                json!({"model":self.model,"temperature":self.temperature,"messages":[{"role":"system","content":system},{"role":"user","content":text}]})
            }
        }
    }
}
fn loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}
pub(super) trait Transport: Sync {
    fn post(&self, body: Value) -> Result<(u16, Value)>;
    fn stream(
        &self,
        body: Value,
        _delta: &mut dyn FnMut(&str) -> Result<()>,
    ) -> Result<(u16, Value)> {
        self.post(body)
    }
}
pub(super) struct Http {
    client: Client,
    url: Url,
    protocol: String,
}
fn network(err: reqwest::Error) -> anyhow::Error {
    if err.is_timeout() {
        anyhow!("timeout")
    } else {
        anyhow!("network_or_proxy_error")
    }
}
fn io_error(err: std::io::Error) -> anyhow::Error {
    if err.kind() == std::io::ErrorKind::TimedOut || err.to_string().contains("timed out") {
        anyhow!("timeout")
    } else {
        anyhow!("network_or_proxy_error")
    }
}
pub(super) fn pin_dns(config: &ps_sync_byos::NetworkConfig, allow_local: bool) -> bool {
    use ps_sync_byos::ProxyMode;
    !allow_local
        && match config.proxy_mode {
            ProxyMode::Direct => true,
            ProxyMode::Custom => false,
            ProxyMode::System => ps_sync_byos::effective_system_proxy(
                &ps_sync_byos::current_system_network_snapshot(),
            )
            .is_none(),
        }
}
impl Http {
    fn new(p: &Profile, store: &impl KeyStore) -> Result<Self> {
        Self::at(p, store, p.endpoint()?)
    }
    fn at(p: &Profile, store: &impl KeyStore, url: Url) -> Result<Self> {
        Self::with_config(p, store, url, resolve_translation_network(p)?)
    }
    pub(super) fn with_config(
        p: &Profile,
        store: &impl KeyStore,
        url: Url,
        mut cfg: ps_sync_byos::NetworkConfig,
    ) -> Result<Self> {
        let key = store
            .get(&p.slot())
            .map_err(|_| anyhow!("keystore_error"))?
            .unwrap_or_default();
        ensure!(
            !key.is_empty() || p.allow_local || loopback(&url),
            "authentication_failed"
        );
        let mut headers = reqwest::header::HeaderMap::new();
        if p.protocol == "anthropic" {
            headers.insert("anthropic-version", "2023-06-01".parse()?);
        }
        if !key.is_empty() {
            let (name, value) = match p.protocol.as_str() {
                "anthropic" => ("x-api-key", key),
                "gemini" => ("x-goog-api-key", key),
                "deepl" => ("authorization", format!("DeepL-Auth-Key {key}")),
                _ => ("authorization", format!("Bearer {key}")),
            };
            let mut value = reqwest::header::HeaderValue::from_str(&value)
                .map_err(|_| anyhow!("authentication_failed"))?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        if loopback(&url) {
            cfg.proxy_mode = ps_sync_byos::ProxyMode::Direct;
        }
        let mut builder = Client::builder()
            .default_headers(headers)
            .redirect(reqwest::redirect::Policy::none());
        let host = url.host_str().context("invalid_endpoint")?;
        if !loopback(&url)
            && pin_dns(&cfg, p.allow_local)
            && host.trim_matches(['[', ']']).parse::<IpAddr>().is_err()
        {
            let addresses: Vec<_> = (host, url.port_or_known_default().unwrap_or(443))
                .to_socket_addrs()
                .map_err(|_| anyhow!("network_or_proxy_error"))?
                .collect();
            ensure!(
                !addresses.is_empty()
                    && addresses.iter().all(|a| crate::updater::public_ip(a.ip())),
                "invalid_endpoint"
            );
            builder = builder.resolve_to_addrs(host, &addresses);
        }
        let builder = ps_sync_byos::apply_network_config(builder, &cfg)
            .map_err(|_| anyhow!("network_or_proxy_error"))?;
        Ok(Self {
            client: builder.build().map_err(network)?,
            url,
            protocol: p.protocol.clone(),
        })
    }
    fn json_response(res: reqwest::blocking::Response) -> Result<(u16, Value)> {
        let status = res.status().as_u16();
        let mut bytes = Vec::new();
        res.take(4 << 20)
            .read_to_end(&mut bytes)
            .map_err(io_error)?;
        Ok((
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        ))
    }
}
impl Transport for Http {
    fn post(&self, body: Value) -> Result<(u16, Value)> {
        Self::json_response(
            self.client
                .post(self.url.clone())
                .json(&body)
                .send()
                .map_err(network)?,
        )
    }
    fn stream(
        &self,
        mut body: Value,
        delta: &mut dyn FnMut(&str) -> Result<()>,
    ) -> Result<(u16, Value)> {
        let mut url = self.url.clone();
        if self.protocol == "gemini" {
            url.set_path(
                &url.path()
                    .replace(":generateContent", ":streamGenerateContent"),
            );
            url.set_query(Some("alt=sse"));
        } else {
            body["stream"] = json!(true);
        }
        let res = self.client.post(url).json(&body).send().map_err(network)?;
        if !res.status().is_success()
            || res
                .headers()
                .get("content-type")
                .and_then(|h| h.to_str().ok())
                .is_some_and(|s| s.to_ascii_lowercase().contains("json"))
        {
            return Self::json_response(res);
        }
        Ok((200, json!({"translated":read_stream(res,delta)?})))
    }
}

fn finish(value: &Value) -> Result<()> {
    if let Some(reason) = value.as_str() {
        ensure!(
            matches!(
                reason.to_ascii_lowercase().as_str(),
                "" | "stop" | "end_turn" | "length" | "max_tokens" | "stop_sequence"
            ),
            "incomplete_translation"
        );
    }
    Ok(())
}
fn pieces(value: &Value) -> Result<String> {
    ensure!(value["error"].is_null(), "provider_error");
    let choice = &value["choices"][0];
    let candidate = &value["candidates"][0];
    finish(&choice["finish_reason"])?;
    finish(&candidate["finishReason"])?;
    finish(&value["delta"]["stop_reason"])?;
    finish(&value["stop_reason"])?;
    if let Some(parts) = candidate["content"]["parts"]
        .as_array()
        .or_else(|| value["content"].as_array())
    {
        return Ok(parts
            .iter()
            .filter(|p| p["thought"] != true)
            .filter_map(|p| p["text"].as_str())
            .collect());
    }
    Ok([
        &choice["delta"]["content"],
        &choice["message"]["content"],
        &value["delta"]["text"],
        &value["content_block"]["text"],
        &value["translations"][0]["text"],
        &value["translated"],
    ]
    .into_iter()
    .find_map(Value::as_str)
    .unwrap_or_default()
    .to_owned())
}

// Buffer partial tags across SSE events so reasoning never reaches the reader.
#[derive(Default)]
struct Prose {
    pending: String,
    thinking: bool,
    text: String,
}
impl Prose {
    fn push(
        &mut self,
        piece: &str,
        last: bool,
        delta: &mut dyn FnMut(&str) -> Result<()>,
    ) -> Result<()> {
        self.pending.push_str(piece);
        let mut consumed = 0;
        let start = self.text.len();
        while consumed < self.pending.len() {
            let rest = &self.pending[consumed..];
            let tag = if self.thinking { "</think>" } else { "<think>" };
            if let Some(i) = rest.find(tag) {
                if !self.thinking {
                    self.text.push_str(&rest[..i]);
                }
                self.thinking = !self.thinking;
                consumed += i + tag.len();
            } else {
                let keep = if last {
                    0
                } else {
                    (1..tag.len())
                        .rev()
                        .find(|&n| rest.ends_with(&tag[..n]))
                        .unwrap_or(0)
                };
                if !self.thinking {
                    self.text.push_str(&rest[..rest.len() - keep]);
                }
                consumed = self.pending.len() - keep;
                break;
            }
        }
        self.pending.drain(..consumed);
        if self.text.len() > start {
            delta(&self.text[start..])?;
        }
        Ok(())
    }
    fn complete(mut self, delta: &mut dyn FnMut(&str) -> Result<()>) -> Result<String> {
        self.push("", true, delta)?;
        ensure!(!self.text.trim().is_empty(), "invalid_response");
        Ok(self.text.trim().to_owned())
    }
}
pub(super) fn read_stream(
    input: impl Read,
    delta: &mut dyn FnMut(&str) -> Result<()>,
) -> Result<String> {
    use std::io::{BufRead, BufReader};
    let mut prose = Prose::default();
    let mut total = 0;
    let mut plain = String::new();
    for line in BufReader::new(input.take((4 << 20) + 1)).lines() {
        let line = line.map_err(io_error)?;
        total += line.len() + 1;
        ensure!(total <= 4 << 20, "invalid_response");
        let line = line.trim_start_matches('\u{feff}').trim();
        if line.starts_with('{') || !plain.is_empty() {
            plain.push_str(line);
            continue;
        }
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if data == "[DONE]" {
            break;
        }
        if data.is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(data).map_err(|_| anyhow!("invalid_response"))?;
        prose.push(&pieces(&value)?, false, delta)?;
    }
    if !plain.is_empty() {
        prose.push(
            &pieces(&serde_json::from_str(&plain).map_err(|_| anyhow!("invalid_response"))?)?,
            false,
            delta,
        )?;
    }
    prose.complete(delta)
}

fn check_status(status: u16, data: &Value) -> Result<()> {
    match status {
        401 | 403 => bail!("authentication_failed"),
        404 => bail!("model_not_found"),
        408 | 504 => bail!("timeout"),
        429 | 456 => bail!("rate_limited"),
        407 | 502 | 503 => bail!("network_or_proxy_error"),
        200..=299 => Ok(()),
        _ if data["error"]["code"] == "model_not_found" => bail!("model_not_found"),
        _ => bail!("provider_error"),
    }
}
fn retry(
    mut send: impl FnMut() -> Result<(u16, Value)>,
    check: impl Fn() -> Result<()>,
) -> Result<(u16, Value)> {
    for attempt in 0..=2 {
        check()?;
        let res = send();
        let transient = match &res {
            Ok((status, _)) => matches!(status, 408 | 429 | 502 | 503 | 504),
            Err(err) => err.to_string() == "timeout",
        };
        if !transient || attempt == 2 {
            return res;
        }
        for _ in 0..(10 << attempt) {
            check()?;
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    unreachable!()
}
pub(super) fn translate(
    t: &impl Transport,
    p: &Profile,
    text: &str,
    target: &str,
) -> Result<String> {
    translate_checked(t, p, text, target, None, || Ok(()))
}
#[allow(clippy::type_complexity)]
pub(super) fn translate_checked(
    t: &impl Transport,
    p: &Profile,
    text: &str,
    target: &str,
    mut stream: Option<&mut dyn FnMut(&str) -> Result<()>>,
    check: impl Fn() -> Result<()>,
) -> Result<String> {
    let mut emitted = false;
    let (status, data) = retry(
        || {
            let body = p.request(text, target);
            if let Some(delta) = stream.as_mut()
                && p.protocol != "deepl"
            {
                let result = t.stream(body, &mut |piece| {
                    check()?;
                    emitted = true;
                    delta(piece)
                });
                // Do not replay a partially delivered stream.
                if emitted && result.is_err() {
                    return Err(anyhow!("incomplete_translation"));
                }
                result
            } else {
                t.post(body)
            }
        },
        &check,
    )?;
    check()?;
    check_status(status, &data)?;
    let mut prose = Prose::default();
    prose.push(&pieces(&data)?, true, &mut |_| Ok(()))?;
    prose.complete(&mut |_| Ok(()))
}
pub(super) fn model_ids(protocol: &str, data: &Value) -> Vec<String> {
    let gemini = protocol == "gemini";
    let mut ids: Vec<_> = data[if gemini { "models" } else { "data" }]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| {
            !gemini
                || item["supportedGenerationMethods"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|m| m == "generateContent"))
        })
        .filter_map(|m| m[if gemini { "name" } else { "id" }].as_str())
        .map(|id| {
            if gemini {
                id.trim_start_matches("models/")
            } else {
                id
            }
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}
pub fn list_models(p: &Profile, store: &impl KeyStore) -> Result<Vec<String>> {
    if p.protocol == "deepl" {
        return Ok(vec!["deepl-free".into(), "deepl-pro".into()]);
    }
    let http = Http::at(p, store, p.models_url()?)?;
    let (status, data) = retry(
        || Http::json_response(http.client.get(http.url.clone()).send().map_err(network)?),
        || Ok(()),
    )?;
    if matches!(status, 404 | 405 | 501) {
        if p.protocol == "anthropic" {
            return Ok(vec![
                "claude-haiku-4-5".into(),
                "claude-sonnet-4-5".into(),
                "claude-opus-4-5".into(),
            ]);
        }
        bail!("models_unavailable");
    }
    check_status(status, &data)?;
    let ids = model_ids(&p.protocol, &data);
    ensure!(!ids.is_empty(), "models_unavailable");
    Ok(ids)
}
pub fn test_provider(p: &Profile, store: &impl KeyStore) -> Result<()> {
    test_provider_sample(p, store).map(|_| ())
}
pub fn test_provider_sample(p: &Profile, store: &impl KeyStore) -> Result<String> {
    translate(&Http::new(p, store)?, p, "Hello", &p.target_language)
}
pub(super) fn connect(p: &Profile, store: &impl KeyStore) -> Result<Http> {
    Http::new(p, store)
}
