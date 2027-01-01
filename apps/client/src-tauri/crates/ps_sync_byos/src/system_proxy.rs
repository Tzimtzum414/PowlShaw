//! Cross-platform OS system proxy & network snapshot resolver + safe loopback
//! local proxy port detector for mainland China proxy clients.
use anyhow::{Context, Result, ensure};
use reqwest::Url;
use serde::{Deserialize, Serialize};

// Shared with the standalone Drive adapter test target (see tests/gdrive.rs).
#[doc(hidden)]
pub use crate::transport::CloudClient;
use std::{
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream},
    sync::{OnceLock, RwLock},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SystemNetworkSnapshot {
    pub network_type: String,
    pub metered: bool,
    pub vpn_active: bool,
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub socks_proxy: Option<String>,
    pub pac_url: Option<String>,
    #[serde(default)]
    pub bypass_list: Vec<String>,
    pub source: String,
}

impl SystemNetworkSnapshot {
    pub fn pac_available(&self) -> bool {
        self.pac_url.as_deref().and_then(sanitize_pac_url).is_some()
    }

    /// PAC scripts are never fetched or executed by the sync transport.
    pub fn pac_direct_fallback(&self) -> bool {
        self.pac_available() && effective_system_proxy(self).is_none()
    }

    /// Only system mode consults this snapshot. A VPN can still route direct sockets.
    pub fn pac_route_hint(&self, mode: crate::ProxyMode) -> Option<&'static str> {
        (mode == crate::ProxyMode::System && self.pac_direct_fallback()).then_some(
            if self.vpn_active {
                "检测到 PAC，云同步不执行 PAC 脚本。当前云盘请求实际直连，仍受系统 VPN 路由影响。"
            } else {
                "检测到 PAC，云同步不执行 PAC 脚本。当前云盘请求实际直连。"
            },
        )
    }
}

// Derive diagnostics from the actual route at serialization time. Keep the
// native snapshot input and Rust struct literals backwards compatible.
impl Serialize for SystemNetworkSnapshot {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("SystemNetworkSnapshot", 13)?;
        state.serialize_field("networkType", &self.network_type)?;
        state.serialize_field("metered", &self.metered)?;
        state.serialize_field("vpnActive", &self.vpn_active)?;
        for (field, value, scheme) in [
            ("httpProxy", &self.http_proxy, "http"),
            ("httpsProxy", &self.https_proxy, "http"),
            ("socksProxy", &self.socks_proxy, "socks5h"),
        ] {
            let endpoint = value
                .as_deref()
                .and_then(|s| sanitize_detected_proxy_url(s, scheme));
            state.serialize_field(field, &endpoint)?;
        }
        let pac = self.pac_url.as_deref().and_then(sanitize_pac_url);
        state.serialize_field("pacUrl", &pac)?;
        state.serialize_field("bypassList", &self.bypass_list)?;
        state.serialize_field("source", &self.source)?;
        state.serialize_field("pacAvailable", &pac.is_some())?;
        state.serialize_field("pacDirectFallback", &self.pac_direct_fallback())?;
        state.serialize_field("pacSupported", &false)?;
        state.serialize_field(
            "systemPacRouteHint",
            &self.pac_route_hint(crate::ProxyMode::System),
        )?;
        state.end()
    }
}

fn sanitize_pac_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.len() > 512 || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let mut url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    // Query strings and fragments can contain private information.
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

impl Default for SystemNetworkSnapshot {
    fn default() -> Self {
        Self {
            network_type: if cfg!(any(target_os = "android", target_os = "ios")) {
                "unknown".into()
            } else {
                "ethernet".into()
            },
            metered: false,
            vpn_active: false,
            http_proxy: None,
            https_proxy: None,
            socks_proxy: None,
            pac_url: None,
            bypass_list: Vec::new(),
            source: "none".into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedLocalProxy {
    pub url: String,
    pub protocol: String,
    pub port: u16,
    pub label: String,
    pub latency_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedSystemProxy {
    pub url: String,
    pub no_proxy: Option<String>,
    pub source: String,
}

fn mobile_snapshot_store() -> &'static RwLock<Option<SystemNetworkSnapshot>> {
    static STORE: OnceLock<RwLock<Option<SystemNetworkSnapshot>>> = OnceLock::new();
    STORE.get_or_init(|| RwLock::new(None))
}

/// Normalize a user- or OS-provided proxy URL for safe use with reqwest.
/// Upgrades `socks5://` to `socks5h://` so DNS resolves remotely through the
/// proxy rather than via locally poisoned ISP resolvers.
pub fn normalize_proxy_url_for_reqwest(raw: &str) -> Result<String> {
    let validated = crate::transport::validate_proxy_url(raw)?;
    if let Some(rest) = validated.strip_prefix("socks5://") {
        Ok(format!("socks5h://{rest}"))
    } else {
        Ok(validated)
    }
}

fn sanitize_detected_proxy_url(raw: &str, default_scheme: &str) -> Option<String> {
    if raw.chars().any(char::is_control) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("{default_scheme}://{trimmed}")
    };
    normalize_proxy_url_for_reqwest(&with_scheme).ok()
}

fn sanitize_runtime_snapshot(mut snapshot: SystemNetworkSnapshot) -> SystemNetworkSnapshot {
    snapshot.http_proxy = snapshot
        .http_proxy
        .as_deref()
        .and_then(|s| sanitize_detected_proxy_url(s, "http"));
    snapshot.https_proxy = snapshot
        .https_proxy
        .as_deref()
        .and_then(|s| sanitize_detected_proxy_url(s, "http"));
    snapshot.socks_proxy = snapshot
        .socks_proxy
        .as_deref()
        .and_then(|s| sanitize_detected_proxy_url(s, "socks5h"));
    snapshot.pac_url = snapshot.pac_url.as_deref().and_then(sanitize_pac_url);
    snapshot.bypass_list = snapshot
        .bypass_list
        .into_iter()
        .flat_map(|entry| normalize_bypass_list(&entry))
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
        .take(128)
        .collect();
    if snapshot.source.trim().is_empty() || snapshot.source == "none" {
        snapshot.source = if cfg!(target_os = "android") {
            "android"
        } else if cfg!(target_os = "ios") {
            "ios"
        } else {
            "runtime"
        }
        .into();
    }
    snapshot
}

/// Update the native network/proxy snapshot reported by Android/iOS or WebView.
pub fn set_runtime_network_snapshot(snapshot: SystemNetworkSnapshot) {
    let snapshot = sanitize_runtime_snapshot(snapshot);
    *mobile_snapshot_store()
        .write()
        .unwrap_or_else(|e| e.into_inner()) = Some(snapshot);
}

pub fn runtime_network_snapshot() -> Option<SystemNetworkSnapshot> {
    mobile_snapshot_store()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// Parse Windows WinINET `ProxyServer` value cleanly.
/// Unlike hyper-util's built-in parser, maps `https=127.0.0.1:7890` to an HTTP
/// CONNECT proxy (`http://127.0.0.1:7890`) rather than TLS-to-proxy `https://`,
/// and maps `socks=127.0.0.1:10808` to `socks5h://127.0.0.1:10808` (remote DNS).
pub fn parse_windows_proxy_server(raw: &str) -> (Option<String>, Option<String>, Option<String>) {
    let mut http = None;
    let mut https = None;
    let mut socks = None;
    let mut fallback_all = None;

    for part in raw.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        if let Some((scheme, authority)) = part.split_once('=') {
            let scheme = scheme.trim().to_ascii_lowercase();
            let authority = authority.trim();
            match scheme.as_str() {
                "http" => {
                    http = sanitize_detected_proxy_url(authority, "http");
                }
                // On Windows WinINET, `https=127.0.0.1:7890` specifies the HTTP
                // CONNECT proxy used for HTTPS targets, NOT a TLS proxy listener.
                "https" => {
                    https = sanitize_detected_proxy_url(authority, "http");
                }
                "socks" | "socks5" | "socks5h" => {
                    socks = sanitize_detected_proxy_url(authority, "socks5h");
                }
                _ => {}
            }
        } else if let Some(url) = sanitize_detected_proxy_url(part, "http") {
            if url.starts_with("socks5h://") {
                socks = Some(url);
            } else {
                fallback_all = Some(url);
            }
        }
    }

    if let Some(all) = fallback_all {
        if http.is_none() {
            http = Some(all.clone());
        }
        if https.is_none() {
            https = Some(all);
        }
    }
    (http, https, socks)
}

pub fn normalize_bypass_list(raw: &str) -> Vec<String> {
    raw.split([';', ','])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|entry| {
            if entry.eq_ignore_ascii_case("<local>") {
                "localhost".to_owned()
            } else if let Some(cidr) = ipv4_wildcard_to_cidr(entry) {
                cidr
            } else {
                entry.trim_start_matches("*.").to_owned()
            }
        })
        .collect()
}

fn ipv4_wildcard_to_cidr(value: &str) -> Option<String> {
    let parts: Vec<&str> = value.split('.').collect();
    let wildcard = parts.iter().position(|p| *p == "*")?;
    if wildcard == 0 || wildcard > 3 || parts[wildcard..].iter().any(|p| *p != "*") {
        return None;
    }
    let mut octets = [0u8; 4];
    for (idx, part) in parts[..wildcard].iter().enumerate() {
        octets[idx] = part.parse::<u8>().ok()?;
    }
    Some(format!(
        "{}.{}.{}.{}/{}",
        octets[0],
        octets[1],
        octets[2],
        octets[3],
        wildcard * 8
    ))
}

fn env_var_nonempty(names: &[&str]) -> Option<String> {
    for name in names {
        if let Ok(val) = std::env::var(name) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn read_env_proxy_snapshot() -> Option<SystemNetworkSnapshot> {
    let https = env_var_nonempty(&["HTTPS_PROXY", "https_proxy"])
        .and_then(|v| sanitize_detected_proxy_url(&v, "http"));
    let http = env_var_nonempty(&["HTTP_PROXY", "http_proxy"])
        .and_then(|v| sanitize_detected_proxy_url(&v, "http"));
    let all = env_var_nonempty(&["ALL_PROXY", "all_proxy"]);
    let socks = all
        .as_deref()
        .filter(|v| v.to_ascii_lowercase().starts_with("socks"))
        .and_then(|v| sanitize_detected_proxy_url(v, "socks5h"));
    let all_http = all
        .as_deref()
        .filter(|v| !v.to_ascii_lowercase().starts_with("socks"))
        .and_then(|v| sanitize_detected_proxy_url(v, "http"));
    let https_proxy = https.or_else(|| all_http.clone());
    let http_proxy = http.or(all_http);
    if https_proxy.is_none() && http_proxy.is_none() && socks.is_none() {
        return None;
    }
    let bypass_list = env_var_nonempty(&["NO_PROXY", "no_proxy"])
        .map(|raw| normalize_bypass_list(&raw))
        .unwrap_or_default();
    Some(SystemNetworkSnapshot {
        network_type: "ethernet".into(),
        metered: false,
        vpn_active: false,
        http_proxy,
        https_proxy,
        socks_proxy: socks,
        pac_url: None,
        bypass_list,
        source: "env".into(),
    })
}

#[cfg(any(target_os = "windows", test))]
fn wininet_snapshot(
    enabled: bool,
    server: Option<&str>,
    bypass: Option<&str>,
    pac: Option<&str>,
) -> Option<SystemNetworkSnapshot> {
    // ProxyServer and ProxyOverride often survive disabling the manual switch.
    let (http_proxy, https_proxy, socks_proxy) = server
        .filter(|_| enabled)
        .map(parse_windows_proxy_server)
        .unwrap_or_default();
    let pac_url = pac.and_then(sanitize_pac_url);
    if http_proxy.is_none() && https_proxy.is_none() && socks_proxy.is_none() && pac_url.is_none() {
        return None;
    }
    Some(SystemNetworkSnapshot {
        http_proxy,
        https_proxy,
        socks_proxy,
        pac_url,
        bypass_list: bypass
            .filter(|_| enabled)
            .map(normalize_bypass_list)
            .unwrap_or_default(),
        source: "wininet".into(),
        ..SystemNetworkSnapshot::default()
    })
}

#[cfg(target_os = "windows")]
fn read_windows_registry_snapshot() -> Option<SystemNetworkSnapshot> {
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD, REG_EXPAND_SZ, REG_SZ, RegCloseKey,
            RegOpenKeyExW, RegQueryValueExW,
        },
    };

    fn wide_z(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_dword(key: HKEY, name: &str) -> Option<u32> {
        let name_w = wide_z(name);
        let mut kind = 0u32;
        let mut val = 0u32;
        let mut len = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                std::ptr::null_mut(),
                &mut kind,
                (&mut val as *mut u32).cast::<u8>(),
                &mut len,
            )
        };
        (status == ERROR_SUCCESS && kind == REG_DWORD && len == 4).then_some(val)
    }

    fn read_string(key: HKEY, name: &str) -> Option<String> {
        let name_w = wide_z(name);
        let mut kind = 0u32;
        let mut bytes = 0u32;
        let status = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                std::ptr::null_mut(),
                &mut kind,
                std::ptr::null_mut(),
                &mut bytes,
            )
        };
        if status != ERROR_SUCCESS
            || !matches!(kind, REG_SZ | REG_EXPAND_SZ)
            || bytes == 0
            || bytes > 8192
        {
            return None;
        }
        let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
        let status = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                std::ptr::null_mut(),
                &mut kind,
                buf.as_mut_ptr().cast::<u8>(),
                &mut bytes,
            )
        };
        if status != ERROR_SUCCESS || !matches!(kind, REG_SZ | REG_EXPAND_SZ) || bytes % 2 != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let text = String::from_utf16_lossy(&buf[..end]).trim().to_owned();
        (!text.is_empty()).then_some(text)
    }

    let subkey = wide_z("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
    let mut hkey: HKEY = std::ptr::null_mut();
    let status =
        unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != ERROR_SUCCESS || hkey.is_null() {
        return None;
    }

    let enabled = read_dword(hkey, "ProxyEnable") == Some(1);
    let proxy_server = enabled.then(|| read_string(hkey, "ProxyServer")).flatten();
    let proxy_override = enabled
        .then(|| read_string(hkey, "ProxyOverride"))
        .flatten();
    let pac_url = read_string(hkey, "AutoConfigURL");
    unsafe {
        RegCloseKey(hkey);
    }
    wininet_snapshot(
        enabled,
        proxy_server.as_deref(),
        proxy_override.as_deref(),
        pac_url.as_deref(),
    )
}

#[cfg(target_os = "macos")]
fn read_macos_scutil_snapshot() -> Option<SystemNetworkSnapshot> {
    use std::process::Command;
    let out = Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    parse_macos_scutil_output(&text)
}

#[cfg(any(target_os = "macos", test))]
pub fn parse_macos_scutil_output(text: &str) -> Option<SystemNetworkSnapshot> {
    use std::collections::HashMap;
    let mut kv = HashMap::<String, String>::new();
    let mut exceptions = Vec::new();
    let mut in_exceptions = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.starts_with("ExceptionsList") && line.contains('<') {
            in_exceptions = true;
            continue;
        }
        if in_exceptions {
            if line == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, val)) = line.split_once(':') {
                let item = val.trim();
                if !item.is_empty() {
                    exceptions.extend(normalize_bypass_list(item));
                }
            }
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            kv.insert(k.trim().to_owned(), v.trim().to_owned());
        }
    }
    let enabled = |k: &str| kv.get(k).is_some_and(|v| v == "1");
    let build = |host_key: &str, port_key: &str, scheme: &str| -> Option<String> {
        let host = kv.get(host_key)?.trim();
        let port = kv.get(port_key)?.trim();
        if host.is_empty() || port.is_empty() || port == "0" {
            return None;
        }
        sanitize_detected_proxy_url(&format!("{scheme}://{host}:{port}"), scheme)
    };
    let http_proxy = if enabled("HTTPEnable") {
        build("HTTPProxy", "HTTPPort", "http")
    } else {
        None
    };
    let https_proxy = if enabled("HTTPSEnable") {
        build("HTTPSProxy", "HTTPSPort", "http")
    } else {
        None
    };
    let socks_proxy = if enabled("SOCKSEnable") {
        build("SOCKSProxy", "SOCKSPort", "socks5h")
    } else {
        None
    };
    let pac_url = if enabled("ProxyAutoConfigEnable") {
        kv.get("ProxyAutoConfigURLString")
            .and_then(|s| sanitize_pac_url(s))
    } else {
        None
    };
    if http_proxy.is_none() && https_proxy.is_none() && socks_proxy.is_none() && pac_url.is_none() {
        return None;
    }
    Some(SystemNetworkSnapshot {
        network_type: "ethernet".into(),
        metered: false,
        vpn_active: false,
        http_proxy,
        https_proxy,
        socks_proxy,
        pac_url,
        bypass_list: exceptions,
        source: "macos".into(),
    })
}

#[cfg(target_os = "linux")]
fn read_linux_gsettings_snapshot() -> Option<SystemNetworkSnapshot> {
    use std::process::Command;
    let get = |schema: &str, key: &str| -> Option<String> {
        let out = Command::new("gsettings")
            .args(["get", schema, key])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        Some(
            String::from_utf8_lossy(&out.stdout)
                .trim()
                .trim_matches('\'')
                .to_owned(),
        )
    };
    gsettings_snapshot(get)
}

#[cfg(any(target_os = "linux", test))]
fn gsettings_snapshot(get: impl Fn(&str, &str) -> Option<String>) -> Option<SystemNetworkSnapshot> {
    let mode = get("org.gnome.system.proxy", "mode")?;
    if mode == "auto" {
        let pac =
            get("org.gnome.system.proxy", "autoconfig-url").and_then(|s| sanitize_pac_url(&s));
        return pac.map(|pac_url| SystemNetworkSnapshot {
            pac_url: Some(pac_url),
            source: "linux_gsettings".into(),
            ..SystemNetworkSnapshot::default()
        });
    }
    if mode != "manual" {
        return None;
    }
    let read_pair = |sub: &str, scheme: &str| -> Option<String> {
        let schema = format!("org.gnome.system.proxy.{sub}");
        let host = get(&schema, "host")?;
        let port = get(&schema, "port")?.parse::<u16>().ok()?;
        if host.is_empty() || port == 0 {
            return None;
        }
        sanitize_detected_proxy_url(&format!("{scheme}://{host}:{port}"), scheme)
    };
    let http_proxy = read_pair("http", "http");
    let https_proxy = read_pair("https", "http");
    let socks_proxy = read_pair("socks", "socks5h");
    if http_proxy.is_none() && https_proxy.is_none() && socks_proxy.is_none() {
        return None;
    }
    Some(SystemNetworkSnapshot {
        network_type: "ethernet".into(),
        metered: false,
        vpn_active: false,
        http_proxy,
        https_proxy,
        socks_proxy,
        pac_url: None,
        bypass_list: get("org.gnome.system.proxy", "ignore-hosts")
            .map(|raw| {
                raw.trim_start_matches("@as ")
                    .trim_matches(['[', ']'])
                    .split(',')
                    .flat_map(|item| normalize_bypass_list(item.trim().trim_matches(['\'', '"'])))
                    .collect()
            })
            .unwrap_or_default(),
        source: "linux_gsettings".into(),
    })
}

#[cfg(any(target_os = "linux", test))]
fn kde_snapshot(get: impl Fn(&str) -> Option<String>) -> Option<SystemNetworkSnapshot> {
    let mut snapshot = SystemNetworkSnapshot {
        source: "linux_kde".into(),
        ..SystemNetworkSnapshot::default()
    };
    match get("ProxyType")?.trim() {
        "1" => {
            let proxy = |key: &str, scheme: &str| {
                let raw = get(key)?;
                // KConfig writes both host:port and "scheme://host port".
                let raw = raw.trim();
                if let Some((host, port)) = raw.rsplit_once(' ') {
                    let port = port.parse::<u16>().ok()?;
                    sanitize_detected_proxy_url(&format!("{host}:{port}"), scheme)
                } else {
                    sanitize_detected_proxy_url(raw, scheme)
                }
            };
            snapshot.http_proxy = proxy("httpProxy", "http");
            snapshot.https_proxy = proxy("httpsProxy", "http");
            snapshot.socks_proxy = proxy("socksProxy", "socks5h");
            effective_system_proxy(&snapshot)?;
            snapshot.bypass_list = get("NoProxyFor")
                .map(|s| normalize_bypass_list(&s))
                .unwrap_or_default();
        }
        "2" => snapshot.pac_url = Some(sanitize_pac_url(&get("Proxy Config Script")?)?),
        _ => return None,
    }
    Some(snapshot)
}

#[cfg(target_os = "linux")]
fn read_linux_kde_snapshot() -> Option<SystemNetworkSnapshot> {
    for executable in ["kreadconfig6", "kreadconfig5"] {
        let get = |key: &str| -> Option<String> {
            let output = std::process::Command::new(executable)
                .args([
                    "--file",
                    "kioslaverc",
                    "--group",
                    "Proxy Settings",
                    "--key",
                    key,
                ])
                .output()
                .ok()?;
            if !output.status.success() || output.stdout.len() > 8192 {
                return None;
            }
            let value = String::from_utf8(output.stdout).ok()?.trim().to_owned();
            (!value.is_empty()).then_some(value)
        };
        if let Some(snapshot) = kde_snapshot(get) {
            return Some(snapshot);
        }
    }
    None
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn desktop_or_env(
    detected: Option<SystemNetworkSnapshot>,
    env: impl FnOnce() -> Option<SystemNetworkSnapshot>,
) -> Option<SystemNetworkSnapshot> {
    let Some(native) = detected else { return env() };
    if effective_system_proxy(&native).is_some() {
        return Some(native);
    }
    // Prefer an explicit environment route over direct in PAC-only mode.
    if let Some(mut manual) = env() {
        manual.pac_url = native.pac_url;
        Some(manual)
    } else {
        Some(native)
    }
}

/// Read the best current OS network & system proxy snapshot across all 5 OSes.
pub fn current_system_network_snapshot() -> SystemNetworkSnapshot {
    let runtime = runtime_network_snapshot();
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        if let Some(snap) = runtime {
            return snap;
        }
        read_env_proxy_snapshot().unwrap_or_default()
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let mut base = SystemNetworkSnapshot::default();
        if let Some(rt) = &runtime {
            if rt.network_type != "unknown" {
                base.network_type = rt.network_type.clone();
            }
            base.metered = rt.metered;
            base.vpn_active = rt.vpn_active;
        }
        let detected = {
            #[cfg(target_os = "windows")]
            {
                desktop_or_env(read_windows_registry_snapshot(), read_env_proxy_snapshot)
            }
            #[cfg(target_os = "macos")]
            {
                desktop_or_env(read_macos_scutil_snapshot(), read_env_proxy_snapshot)
            }
            #[cfg(target_os = "linux")]
            {
                read_env_proxy_snapshot()
                    .or_else(read_linux_gsettings_snapshot)
                    .or_else(read_linux_kde_snapshot)
            }
            #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
            {
                read_env_proxy_snapshot()
            }
        };
        if let Some(mut snap) = detected {
            if runtime.is_some() {
                snap.network_type = base.network_type;
                snap.metered = base.metered;
            }
            snap.vpn_active |= base.vpn_active;
            snap
        } else {
            base
        }
    }
}

/// Select a manual endpoint. For None, inspect snapshot.pac_direct_fallback()
/// to distinguish an unsupported PAC script from an ordinary direct route.
pub fn effective_system_proxy(snapshot: &SystemNetworkSnapshot) -> Option<ResolvedSystemProxy> {
    let url = [
        (snapshot.https_proxy.as_deref(), "http"),
        (snapshot.http_proxy.as_deref(), "http"),
        (snapshot.socks_proxy.as_deref(), "socks5h"),
    ]
    .into_iter()
    .find_map(|(value, scheme)| sanitize_detected_proxy_url(value?, scheme))?;
    let mut bypass = vec![
        "localhost".to_owned(),
        "127.0.0.1".to_owned(),
        "::1".to_owned(),
    ];
    for item in &snapshot.bypass_list {
        if !bypass
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(item))
        {
            bypass.push(item.clone());
        }
    }
    Some(ResolvedSystemProxy {
        url,
        no_proxy: Some(bypass.join(",")),
        source: snapshot.source.clone(),
    })
}

/// Curated mainland China local proxy ports (strictly loopback 127.0.0.1 only).
const COMMON_CHINA_PROXY_PORTS: &[(u16, &str)] = &[
    (7890, "Clash / Mihomo 混合端口"),
    (7897, "Clash Verge 混合端口"),
    (7891, "Clash SOCKS5 端口"),
    (10809, "v2rayN / v2rayNG HTTP 端口"),
    (10808, "v2rayN / v2rayNG SOCKS5 端口"),
    (2080, "sing-box / NekoBox 混合端口"),
    (2081, "sing-box HTTP 端口"),
    (6152, "Surge / Stash HTTP 端口"),
    (6153, "Surge / Stash SOCKS5 端口"),
    (1080, "通用 SOCKS5 代理端口"),
    (1087, "V2RayU HTTP 端口"),
    (20171, "v2rayA HTTP 端口"),
    (8889, "本地 HTTP 代理端口"),
];

fn probe_socks5(addr: SocketAddr, timeout: Duration) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    // RFC 1928 greeting: VER=5, NMETHODS=1, METHOD=0x00 (No Auth).
    if stream.write_all(&[0x05, 0x01, 0x00]).is_err() {
        return false;
    }
    let mut reply = [0u8; 2];
    if stream.read_exact(&mut reply).is_err() {
        return false;
    }
    // Accept 0x00 (no auth) or 0x02 (username/password auth) — reject 0xFF/HTTP text.
    reply[0] == 0x05 && matches!(reply[1], 0x00 | 0x02)
}

fn probe_http_proxy(addr: SocketAddr, timeout: Duration) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    // Safe non-forwarding malformed-authority CONNECT probe:
    // - HTTP proxies reply with HTTP/1.x 400/403/405/407/502 (or proxy headers) without
    //   making any outbound connection because `.invalid` / port 0 is unroutable.
    // - Plain web/Vite/Next servers reject or don't act as proxies; we ALSO check that
    //   if a 200 OK web page is returned, it is NOT a proxy!
    let req = b"CONNECT 0.0.0.0:0 HTTP/1.1\r\nHost: 0.0.0.0:0\r\n\r\n";
    if stream.write_all(req).is_err() {
        return false;
    }
    let mut buf = [0u8; 256];
    let n = match stream.read(&mut buf) {
        Ok(n) if n >= 12 => n,
        _ => return false,
    };
    let head = String::from_utf8_lossy(&buf[..n]);
    let first_line = head.lines().next().unwrap_or("");
    if !first_line.starts_with("HTTP/1.") {
        return false;
    }
    let status = first_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok());
    // Reject 200 HTML/API responses and 404/405/501 typical of plain HTTP web servers
    // unless proxy-specific headers are present.
    let lower = head.to_ascii_lowercase();
    if lower.contains("proxy-authenticate") || lower.contains("proxy-agent") {
        return true;
    }
    if lower.contains("content-type: text/html")
        || lower.contains("x-powered-by:")
        || lower.contains("clash") && status == Some(404)
    {
        return false;
    }
    matches!(status, Some(400 | 403 | 407 | 502 | 503))
}

/// Probe a single loopback port and identify whether it serves HTTP proxy,
/// SOCKS5 proxy, or mixed (both HTTP & SOCKS5).
pub fn fingerprint_loopback_proxy(
    port: u16,
    label: &str,
    timeout: Duration,
) -> Option<DetectedLocalProxy> {
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let started = Instant::now();
    // Quick TCP connect check first so closed ports bail immediately.
    let stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    drop(stream);

    let is_socks5 = probe_socks5(addr, timeout);
    let is_http = probe_http_proxy(addr, timeout);
    let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;

    if is_http && is_socks5 {
        Some(DetectedLocalProxy {
            url: format!("http://127.0.0.1:{port}"),
            protocol: "mixed".into(),
            port,
            label: label.to_owned(),
            latency_ms,
        })
    } else if is_http {
        Some(DetectedLocalProxy {
            url: format!("http://127.0.0.1:{port}"),
            protocol: "http".into(),
            port,
            label: label.to_owned(),
            latency_ms,
        })
    } else if is_socks5 {
        Some(DetectedLocalProxy {
            url: format!("socks5h://127.0.0.1:{port}"),
            protocol: "socks5h".into(),
            port,
            label: label.to_owned(),
            latency_ms,
        })
    } else {
        None
    }
}

/// Safely probe common local mainland China proxy ports on `127.0.0.1` ONLY.
/// Runs in parallel with tight loopback timeouts (< 500 ms total).
pub fn detect_local_proxies() -> Vec<DetectedLocalProxy> {
    let timeout = Duration::from_millis(180);
    let mut results = thread::scope(|scope| {
        let handles: Vec<_> = COMMON_CHINA_PROXY_PORTS
            .iter()
            .map(|&(port, label)| {
                scope.spawn(move || fingerprint_loopback_proxy(port, label, timeout))
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok().flatten())
            .collect::<Vec<_>>()
    });
    results.sort_by_key(|p| {
        let rank = match p.protocol.as_str() {
            "mixed" => 0,
            "http" => 1,
            _ => 2,
        };
        (rank, p.latency_ms, p.port)
    });
    results
}

/// Build a reqwest::Proxy from a validated URL (upgrading socks5 -> socks5h) and optional NoProxy.
pub fn build_reqwest_proxy(raw_url: &str, no_proxy: Option<&str>) -> Result<reqwest::Proxy> {
    let normalized = normalize_proxy_url_for_reqwest(raw_url)?;
    let mut proxy = reqwest::Proxy::all(&normalized)
        .map_err(reqwest::Error::without_url)
        .context("invalid proxy configuration")?;
    if let Some(rules) = no_proxy.filter(|s| !s.trim().is_empty()) {
        proxy = proxy.no_proxy(reqwest::NoProxy::from_string(rules));
    }
    Ok(proxy)
}

/// Validate a custom OneDrive/Entra client ID (canonical UUID).
pub fn validate_uuid_client_id(raw: &str) -> Result<String> {
    let s = raw.trim().to_ascii_lowercase();
    let parts: Vec<&str> = s.split('-').collect();
    ensure!(
        parts.len() == 5
            && [8, 4, 4, 4, 12].iter().zip(parts.iter()).all(
                |(&len, part)| part.len() == len && part.bytes().all(|b| b.is_ascii_hexdigit())
            ),
        "invalid client ID format"
    );
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn pac_only_is_visible_and_explicit_routes_take_priority() -> Result<()> {
        let pac = "https://example.test/route.pac";
        let mut snap = parse_macos_scutil_output(&format!(
            "ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : {pac}\nHTTPEnable : 0\nHTTPProxy : stale"
        )).expect("PAC snapshot");
        assert!(effective_system_proxy(&snap).is_none());
        let report = serde_json::to_value(&snap)?;
        assert_eq!(report["pacUrl"], pac);
        assert_eq!(report["pacAvailable"], true);
        assert_eq!(report["pacSupported"], false);
        assert_eq!(report["pacDirectFallback"], true);
        let hint = report["systemPacRouteHint"].as_str().unwrap();
        assert!(hint.contains("检测到 PAC") && hint.contains("当前云盘请求实际直连"));
        assert!(!hint.contains(pac));
        assert_eq!(snap.pac_route_hint(crate::ProxyMode::Direct), None);
        assert_eq!(snap.pac_route_hint(crate::ProxyMode::Custom), None);
        snap.vpn_active = true;
        assert!(
            snap.pac_route_hint(crate::ProxyMode::System)
                .unwrap()
                .contains("VPN")
        );
        snap.socks_proxy = Some("localhost:1080".into());
        snap.http_proxy = Some("localhost:8080".into());
        snap.https_proxy = Some("localhost:8888".into());
        assert!(!snap.pac_direct_fallback());
        assert!(serde_json::to_value(&snap)?["systemPacRouteHint"].is_null());
        assert_eq!(
            effective_system_proxy(&snap).unwrap().url,
            "http://localhost:8888"
        );
        snap.https_proxy = None;
        assert_eq!(
            effective_system_proxy(&snap).unwrap().url,
            "http://localhost:8080"
        );
        snap.http_proxy = None;
        assert_eq!(
            effective_system_proxy(&snap).unwrap().url,
            "socks5h://localhost:1080"
        );
        Ok(())
    }

    #[test]
    fn direct_and_vpn_without_pac_do_not_report_a_pac_fallback() -> Result<()> {
        for vpn_active in [false, true] {
            let snapshot = SystemNetworkSnapshot {
                vpn_active,
                ..Default::default()
            };
            assert!(effective_system_proxy(&snapshot).is_none());
            let report = serde_json::to_value(snapshot)?;
            assert_eq!(report["vpnActive"], vpn_active);
            assert_eq!(report["pacDirectFallback"], false);
            assert!(report["systemPacRouteHint"].is_null());
        }
        Ok(())
    }

    #[test]
    fn system_bypass_reaches_origin_and_manual_http_overrides_it() -> Result<()> {
        let origin = TcpListener::bind("127.0.0.1:0")?;
        let proxy = TcpListener::bind("127.0.0.1:0")?;
        let url = format!(
            "http://drive.example.test:{}/object",
            origin.local_addr()?.port()
        );
        let endpoint = format!("http://{}", proxy.local_addr()?);
        let snapshot = SystemNetworkSnapshot {
            http_proxy: Some(endpoint.clone()),
            bypass_list: normalize_bypass_list("*.example.test"),
            ..Default::default()
        };
        let route = effective_system_proxy(&snapshot).unwrap();
        let system = reqwest::blocking::Client::builder()
            .no_proxy()
            .resolve("drive.example.test", origin.local_addr()?)
            .proxy(build_reqwest_proxy(&route.url, route.no_proxy.as_deref())?)
            .build()?;
        let custom = CloudClient::from_builder(
            &crate::NetworkConfig {
                proxy_mode: crate::ProxyMode::Custom,
                proxy_url: Some(endpoint),
                ..Default::default()
            },
            reqwest::blocking::Client::builder(),
        )?;
        for (listener, client, prefix) in [
            (origin, &system, "GET /object "),
            (proxy, &*custom, "GET http://drive.example.test:"),
        ] {
            let reply = thread::spawn(move || -> Result<()> {
                let (mut socket, _) = listener.accept()?;
                socket.set_read_timeout(Some(Duration::from_secs(2)))?;
                let mut request = [0; 2048];
                let len = socket.read(&mut request)?;
                ensure!(request[..len].starts_with(prefix.as_bytes()));
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")?;
                Ok(())
            });
            assert!(
                client
                    .get(&url)
                    .timeout(Duration::from_secs(3))
                    .send()?
                    .status()
                    .is_success()
            );
            reply.join().unwrap()?;
        }
        Ok(())
    }

    #[test]
    fn disabled_wininet_ignores_stale_server_and_bypass_but_preserves_pac() {
        let stale = Some("localhost:9999");
        assert!(wininet_snapshot(false, stale, Some("*"), None).is_none());
        let native = wininet_snapshot(false, stale, Some("*"), Some("https://example.test/p.pac"));
        assert!(native.as_ref().unwrap().pac_direct_fallback());
        let effective = desktop_or_env(native, || {
            Some(SystemNetworkSnapshot {
                http_proxy: Some("localhost:8080".into()),
                source: "env".into(),
                ..Default::default()
            })
        })
        .unwrap();
        assert_eq!(effective.source, "env");
        assert!(effective.pac_available() && !effective.pac_direct_fallback());
        assert!(effective.bypass_list.is_empty());
    }

    #[test]
    fn mobile_snapshots_keep_vpn_and_normalize_manual_and_pac_fields() -> Result<()> {
        let input = serde_json::json!({
            "networkType": "wifi", "vpnActive": true, "metered": true,
            "socksProxy": "localhost:1080", "bypassList": ["*.example.test"],
            "pacUrl": "https://example.test/p.pac?private"
        });
        let snap = sanitize_runtime_snapshot(serde_json::from_value(input)?);
        assert!(snap.vpn_active && snap.metered);
        assert_eq!(snap.network_type, "wifi");
        assert_eq!(snap.pac_url.as_deref(), Some("https://example.test/p.pac"));
        let route = effective_system_proxy(&snap).unwrap();
        assert_eq!(route.url, "socks5h://localhost:1080");
        assert_eq!(
            route.no_proxy.as_deref(),
            Some("localhost,127.0.0.1,::1,example.test")
        );
        assert!(sanitize_pac_url("file:///invalid").is_none());
        Ok(())
    }

    #[test]
    fn linux_manual_and_auto_routes_preserve_exceptions_and_pac() {
        let kde = kde_snapshot(|key| {
            Some(
                match key {
                    "ProxyType" => "1",
                    "httpsProxy" => "http://localhost 8888",
                    "NoProxyFor" => "localhost,*.example.test",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap();
        assert_eq!(kde.https_proxy.as_deref(), Some("http://localhost:8888"));
        assert_eq!(kde.bypass_list, ["localhost", "example.test"]);
        let pac = kde_snapshot(|key| {
            Some(
                match key {
                    "ProxyType" => "2",
                    "Proxy Config Script" => "https://example.test/route.pac",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap();
        assert!(pac.pac_direct_fallback());
        let gnome = gsettings_snapshot(|schema, key| {
            Some(
                match (schema, key) {
                    (_, "mode") => "manual",
                    ("org.gnome.system.proxy.http", "host") => "localhost",
                    ("org.gnome.system.proxy.http", "port") => "8080",
                    (_, "ignore-hosts") => "['localhost', '*.example.test']",
                    _ => return None,
                }
                .into(),
            )
        })
        .unwrap();
        assert_eq!(gnome.http_proxy.as_deref(), Some("http://localhost:8080"));
        assert_eq!(gnome.bypass_list, kde.bypass_list);
    }

    #[test]
    fn windows_proxy_server_maps_https_to_http_connect_and_socks_to_socks5h() {
        let (http, https, socks) = parse_windows_proxy_server(
            "http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:7891",
        );
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(socks.as_deref(), Some("socks5h://127.0.0.1:7891"));

        let (http, https, socks) = parse_windows_proxy_server("127.0.0.1:7897");
        assert_eq!(http.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(https.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(socks, None);

        let (http, https, socks) = parse_windows_proxy_server("socks=127.0.0.1:10808;");
        assert_eq!(http, None);
        assert_eq!(https, None);
        assert_eq!(socks.as_deref(), Some("socks5h://127.0.0.1:10808"));
    }

    #[test]
    fn socks5_urls_auto_upgrade_to_socks5h_for_remote_dns() -> Result<()> {
        assert_eq!(
            normalize_proxy_url_for_reqwest("socks5://127.0.0.1:10808")?,
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            normalize_proxy_url_for_reqwest("socks5h://127.0.0.1:10808/")?,
            "socks5h://127.0.0.1:10808"
        );
        assert_eq!(
            normalize_proxy_url_for_reqwest("http://127.0.0.1:7890")?,
            "http://127.0.0.1:7890"
        );
        Ok(())
    }

    #[test]
    fn macos_scutil_parser_extracts_http_https_socks_pac_and_exceptions() {
        let sample = r#"
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : 127.0.0.1
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
"#;
        let snap = parse_macos_scutil_output(sample).expect("parsed macOS snapshot");
        assert_eq!(snap.http_proxy.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(snap.https_proxy.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(
            snap.socks_proxy.as_deref(),
            Some("socks5h://127.0.0.1:7891")
        );
        assert!(snap.bypass_list.contains(&"local".to_owned()));
        assert!(snap.bypass_list.contains(&"127.0.0.1".to_owned()));
    }

    #[test]
    fn loopback_fingerprinter_distinguishes_socks5_http_and_plain_web_servers() -> Result<()> {
        // 1. Mock SOCKS5 server
        let socks_listener = TcpListener::bind("127.0.0.1:0")?;
        let socks_port = socks_listener.local_addr()?.port();
        let socks_thread = thread::spawn(move || {
            for _ in 0..3 {
                if let Ok((mut s, _)) = socks_listener.accept() {
                    let mut buf = [0u8; 32];
                    if let Ok(n) = s.read(&mut buf)
                        && n >= 2
                        && buf[0] == 0x05
                    {
                        let _ = s.write_all(&[0x05, 0x00]);
                    }
                }
            }
        });
        let detected =
            fingerprint_loopback_proxy(socks_port, "Mock SOCKS5", Duration::from_millis(300))
                .expect("detected socks5");
        assert_eq!(detected.protocol, "socks5h");
        assert_eq!(detected.url, format!("socks5h://127.0.0.1:{socks_port}"));
        let _ = TcpStream::connect(("127.0.0.1", socks_port));
        let _ = socks_thread.join();

        // 2. Mock HTTP proxy returning 407 Proxy Authentication Required
        let http_listener = TcpListener::bind("127.0.0.1:0")?;
        let http_port = http_listener.local_addr()?.port();
        let http_thread = thread::spawn(move || {
            for _ in 0..3 {
                if let Ok((mut s, _)) = http_listener.accept() {
                    let mut buf = [0u8; 128];
                    if let Ok(n) = s.read(&mut buf)
                        && buf[..n].starts_with(b"CONNECT")
                    {
                        let _ = s.write_all(
                            b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n",
                        );
                    }
                }
            }
        });
        let detected =
            fingerprint_loopback_proxy(http_port, "Mock HTTP", Duration::from_millis(300))
                .expect("detected http proxy");
        assert_eq!(detected.protocol, "http");
        assert_eq!(detected.url, format!("http://127.0.0.1:{http_port}"));
        let _ = TcpStream::connect(("127.0.0.1", http_port));
        let _ = http_thread.join();

        // 3. Plain HTML web server must NOT be misclassified as a proxy
        let web_listener = TcpListener::bind("127.0.0.1:0")?;
        let web_port = web_listener.local_addr()?.port();
        let web_thread = thread::spawn(move || {
            for _ in 0..3 {
                if let Ok((mut s, _)) = web_listener.accept() {
                    let mut buf = [0u8; 128];
                    let _ = s.read(&mut buf);
                    let _ = s.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<html>Vite</html>",
                    );
                }
            }
        });
        assert!(fingerprint_loopback_proxy(web_port, "Vite", Duration::from_millis(300)).is_none());
        let _ = TcpStream::connect(("127.0.0.1", web_port));
        let _ = web_thread.join();
        Ok(())
    }

    #[test]
    fn bypass_normalization_handles_local_and_wildcards() {
        let list = normalize_bypass_list("<local>;127.*;*.cn;192.168.*");
        assert_eq!(
            list,
            vec!["localhost", "127.0.0.0/8", "cn", "192.168.0.0/16"]
        );
    }
}
