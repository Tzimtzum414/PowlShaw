use super::*;
use reqwest::{Url, blocking::Client};
use std::{
    io::Read,
    net::{IpAddr, ToSocketAddrs},
    time::Duration,
};

pub fn presets() -> Value {
    json!([
        {"id":"openai","baseUrl":"https://api.openai.com/v1","model":"gpt-4o-mini"},
        {"id":"deepseek","baseUrl":"https://api.deepseek.com/v1","model":"deepseek-chat"},
        {"id":"gemini","baseUrl":"https://generativelanguage.googleapis.com/v1beta/openai","model":"gemini-2.5-flash"},
        {"id":"claude-proxy","baseUrl":"","model":"claude-sonnet-4-5"},
        {"id":"siliconflow","baseUrl":"https://api.siliconflow.cn/v1","model":"Qwen/Qwen2.5-7B-Instruct"},
        {"id":"custom","baseUrl":"","model":""},
        {"id":"deepl-free","protocol":"deepl","baseUrl":"https://api-free.deepl.com"},
        {"id":"deepl-pro","protocol":"deepl","baseUrl":"https://api.deepl.com"}
    ])
}
fn concurrency() -> usize {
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
}
impl Profile {
    pub(super) fn endpoint(&self) -> Result<Url> {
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
        let suffix = match self.protocol.as_str() {
            "openai" | "openai-compatible" if !self.model.trim().is_empty() => "/chat/completions",
            "deepl" => "/v2/translate",
            _ => bail!("invalid_profile"),
        };
        let base = self.base_url.trim_end_matches('/');
        let path =
            if base.ends_with(suffix) || self.protocol == "deepl" && base.ends_with("/translate") {
                base.to_owned()
            } else if self.protocol == "deepl" && base.ends_with("/v2") {
                format!("{base}/translate")
            } else {
                format!("{base}{suffix}")
            };
        let url = Url::parse(&path).map_err(|_| anyhow!("invalid_endpoint"))?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        ensure!(
            url.query().is_none()
                && url.fragment().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && (crate::updater::public_https(&url)
                    || local && self.allow_local && matches!(url.scheme(), "http" | "https")),
            "invalid_endpoint"
        );
        Ok(url)
    }
    pub(super) fn slot(&self) -> String {
        // A change of endpoint must never forward the old credential.
        format!(
            "translation-{}-{:x}",
            self.id,
            Sha256::digest(self.base_url.as_bytes())
        )
    }
    fn request(&self, text: &str, target: &str) -> Value {
        if self.protocol == "deepl" {
            let lang = match target {
                "zh-CN" => "ZH-HANS".into(),
                "zh-TW" => "ZH-HANT".into(),
                _ => target.to_ascii_uppercase(),
            };
            json!({"text":[text],"target_lang":lang})
        } else {
            let prompt = self.system_prompt.replace("{target}", target);
            json!({"model":self.model,"temperature":self.temperature,"messages":[
                {"role":"system","content":format!("Translate the following passage into {target}. Return only its translation.\n{prompt}")},
                {"role":"user","content":text}
            ]})
        }
    }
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
    authorization: String,
}
fn network(err: reqwest::Error) -> anyhow::Error {
    if err.is_timeout() {
        anyhow!("timeout")
    } else {
        anyhow!("network_or_proxy_error")
    }
}
impl Http {
    fn new(p: &Profile, store: &impl KeyStore) -> Result<Self> {
        let url = p.endpoint()?;
        let key = store
            .get(&p.slot())
            .map_err(|_| anyhow!("keystore_error"))?
            .unwrap_or_default();
        ensure!(
            !key.is_empty() || matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")),
            "authentication_failed"
        );
        let authorization = if key.is_empty() {
            String::new()
        } else if p.protocol == "deepl" {
            format!("DeepL-Auth-Key {key}")
        } else {
            format!("Bearer {key}")
        };
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(45));
        let host = url.host_str().context("invalid_endpoint")?;
        if matches!(host, "localhost" | "127.0.0.1" | "[::1]") {
            builder = builder.no_proxy().resolve(
                "localhost",
                std::net::SocketAddr::from((
                    [127, 0, 0, 1],
                    url.port_or_known_default().unwrap_or(80),
                )),
            );
        } else {
            if host.trim_matches(['[', ']']).parse::<IpAddr>().is_err() {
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
            builder = ps_sync_byos::apply_network_config(
                builder,
                &ps_sync_byos::default_network_config(),
            )
            .map_err(|_| anyhow!("network_or_proxy_error"))?;
        }
        Ok(Self {
            client: builder.build().map_err(network)?,
            url,
            authorization,
        })
    }
}
impl Http {
    fn send(&self, body: &Value) -> Result<reqwest::blocking::Response> {
        let mut req = self.client.post(self.url.clone()).json(body);
        if !self.authorization.is_empty() {
            req = req.header("Authorization", &self.authorization);
        }
        req.send().map_err(network)
    }
    fn json_response(res: reqwest::blocking::Response) -> Result<(u16, Value)> {
        let status = res.status().as_u16();
        let mut bytes = Vec::new();
        res.take(1024 * 1024)
            .read_to_end(&mut bytes)
            .map_err(|_| anyhow!("network_or_proxy_error"))?;
        Ok((
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        ))
    }
}
impl Transport for Http {
    fn post(&self, body: Value) -> Result<(u16, Value)> {
        Self::json_response(self.send(&body)?)
    }
    fn stream(
        &self,
        mut body: Value,
        delta: &mut dyn FnMut(&str) -> Result<()>,
    ) -> Result<(u16, Value)> {
        body["stream"] = json!(true);
        let response = self.send(&body)?;
        if !response.status().is_success()
            || !response
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| s.starts_with("text/event-stream"))
        {
            return Self::json_response(response);
        }
        let text = read_stream(response, delta)?;
        Ok((200, json!({"choices":[{"message":{"content":text}}]})))
    }
}
pub(super) fn read_stream(
    input: impl Read,
    delta: &mut dyn FnMut(&str) -> Result<()>,
) -> Result<String> {
    use std::io::{BufRead, BufReader};
    let mut text = String::new();
    let mut finished = false;
    for line in BufReader::new(input.take(4 << 20)).lines() {
        let line = line.map_err(|_| anyhow!("network_or_proxy_error"))?;
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if data == "[DONE]" {
            finished = true;
            break;
        }
        if data.is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(data).map_err(|_| anyhow!("invalid_response"))?;
        ensure!(value.get("error").is_none(), "provider_error");
        let choice = &value["choices"][0];
        if let Some(piece) = choice["delta"]["content"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            delta(piece)?;
            text.push_str(piece);
        }
        if let Some(reason) = choice["finish_reason"].as_str() {
            ensure!(reason == "stop", "incomplete_translation");
            finished = true;
        }
    }
    ensure!(finished, "incomplete_translation");
    Ok(text)
}
pub(super) fn translate(
    t: &impl Transport,
    p: &Profile,
    text: &str,
    target: &str,
) -> Result<String> {
    response(p, t.post(p.request(text, target))?)
}
pub(super) fn translate_stream(
    t: &impl Transport,
    p: &Profile,
    text: &str,
    target: &str,
    mut delta: impl FnMut(&str) -> Result<()>,
) -> Result<String> {
    if p.protocol == "deepl" {
        return translate(t, p, text, target);
    }
    response(p, t.stream(p.request(text, target), &mut delta)?)
}
fn response(p: &Profile, (status, data): (u16, Value)) -> Result<String> {
    match status {
        401 | 403 => bail!("authentication_failed"),
        404 if p.protocol != "deepl" => bail!("model_not_found"),
        408 | 504 => bail!("timeout"),
        429 | 456 => bail!("rate_limited"),
        407 | 502 | 503 => bail!("network_or_proxy_error"),
        200..=299 => {}
        _ if data["error"]["code"] == "model_not_found" => bail!("model_not_found"),
        _ => bail!("provider_error"),
    }
    let text = if p.protocol == "deepl" {
        &data["translations"][0]["text"]
    } else {
        &data["choices"][0]["message"]["content"]
    };
    Ok(text
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .context("invalid_response")?
        .to_owned())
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
