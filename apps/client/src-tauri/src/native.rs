use anyhow::{Context, Result, ensure};
use ps_keystore::KeyStore;
use serde_json::Value as V;
use serde_json::json;
use std::{
    fs::File,
    io::Write,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};
#[cfg(not(target_os = "android"))]
use tauri_plugin_dialog::DialogExt;
#[cfg(not(target_os = "android"))]
pub type Vault = ps_keystore::native::SystemStore;
#[cfg(target_os = "android")]
#[derive(Clone)]
pub struct Vault(AppHandle);

pub fn platform_script() -> String {
    let default_online = if cfg!(any(target_os = "android", target_os = "ios")) {
        "unknown"
    } else {
        "ethernet"
    };
    format!(
        r#"Object.defineProperty(window,'__PS_PLATFORM__',{{value:'{}'}});if (window === window.top) {{
          const network = navigator.connection;
          const refresh = () => {{
            const networkType = navigator.onLine === false ? 'offline' : network?.type || '{default_online}';
            window.__TAURI_INTERNALS__?.invoke('byos_network_changed', {{networkType}}).catch(() => {{}});
          }};
          window.addEventListener('online', refresh);
          window.addEventListener('offline', refresh);
          network?.addEventListener('change', refresh);
          window.addEventListener('ps-native-network-changed', (ev) => {{
            const detail = ev?.detail;
            if (detail && typeof detail === 'object') {{
              window.__TAURI_INTERNALS__?.invoke('byos_network_changed', detail).catch(() => {{}});
            }} else {{
              refresh();
            }}
          }});
          window.addEventListener('DOMContentLoaded', refresh, {{once: true}});
        }}"#,
        std::env::consts::OS,
    )
}

#[cfg(mobile)]
pub fn refresh_mobile_network_snapshot(app: &AppHandle) {
    if let Ok(raw) = call(app, "getNetworkSnapshot", json!({})) {
        let bypass_list = raw["bypassList"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let network_type = raw["networkType"].as_str().unwrap_or("unknown").to_owned();
        let metered = raw["metered"]
            .as_bool()
            .unwrap_or(!matches!(network_type.as_str(), "wifi" | "ethernet"));
        ps_sync_byos::set_runtime_network_snapshot(ps_sync_byos::SystemNetworkSnapshot {
            network_type,
            metered,
            vpn_active: raw["vpnActive"].as_bool().unwrap_or(false),
            http_proxy: raw["httpProxy"].as_str().map(str::to_owned),
            https_proxy: raw["httpsProxy"].as_str().map(str::to_owned),
            socks_proxy: raw["socksProxy"].as_str().map(str::to_owned),
            pac_url: raw["pacUrl"].as_str().map(str::to_owned),
            bypass_list,
            source: raw["source"].as_str().unwrap_or("mobile-native").to_owned(),
        });
    }
}

#[cfg(not(mobile))]
pub fn refresh_mobile_network_snapshot(_app: &AppHandle) {}

#[cfg(mobile)]
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    #[cfg(target_os = "ios")]
    tauri::ios_plugin_binding!(init_plugin_system_chrome);
    let builder = tauri::plugin::Builder::new("system-chrome")
        .js_init_script(format!(
            "{}Object.defineProperty(window,'__PS_MOBILE_OS__',{{value:'{}'}});",
            platform_script(),
            std::env::consts::OS
        ))
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let handle = api.register_android_plugin("com.powlshaw.app", "SystemChromePlugin")?;
            #[cfg(target_os = "ios")]
            let handle = api.register_ios_plugin(init_plugin_system_chrome)?;
            #[cfg(target_os = "ios")]
            app.manage(PendingOAuth::default());
            app.manage(handle);
            Ok(())
        });
    #[cfg(target_os = "ios")]
    let builder = builder.on_event(|app, event| {
        use tauri::Emitter;
        if let tauri::RunEvent::Opened { urls } = event {
            for url in urls {
                let Some(nonce) = mobile_oauth_nonce(url) else {
                    continue;
                };
                if !app
                    .state::<crate::State>()
                    .drive_auth
                    .accepts_callback(&nonce)
                {
                    continue;
                }
                if let Ok(mut pending) = app.state::<PendingOAuth>().lock() {
                    *pending = Some(url.to_string());
                }
                let _ = app.emit_to("main", "ps-oauth-callback", json!({"url":url.as_str()}));
            }
        }
    });
    builder.build()
}
#[cfg(mobile)]
pub fn call(app: &AppHandle, method: &str, args: V) -> Result<V> {
    Ok(app
        .state::<tauri::plugin::PluginHandle<tauri::Wry>>()
        .run_mobile_plugin(method, args)?)
}
#[cfg(target_os = "android")]
impl KeyStore for Vault {
    fn get(&self, k: &str) -> Result<Option<String>> {
        Ok(
            call(&self.0, "vault", json!({"op":"get","key":k}))?["value"]
                .as_str()
                .map(str::to_owned),
        )
    }
    fn set(&mut self, k: &str, v: &str) -> Result<()> {
        call(&self.0, "vault", json!({"op":"set","key":k,"value":v}))?;
        Ok(())
    }
    fn remove(&mut self, k: &str) -> Result<()> {
        call(&self.0, "vault", json!({"op":"remove","key":k}))?;
        Ok(())
    }
}
fn legacy(_app: &AppHandle, _key: &str) -> Result<Option<String>> {
    #[cfg(mobile)]
    return Ok(
        call(_app, "vault", json!({"op":"legacy","key":_key}))?["value"]
            .as_str()
            .map(str::to_owned),
    );
    #[cfg(desktop)]
    Ok(None)
}
// Refresh callbacks need an owned handle to the same platform store. They
// already run under State.client and must never acquire that mutex again.
pub fn vault(_app: &AppHandle) -> Vault {
    #[cfg(target_os = "android")]
    return Vault(_app.clone());
    #[cfg(not(target_os = "android"))]
    ps_keystore::native::SystemStore
}

pub fn default_data_root(app: &AppHandle) -> Result<PathBuf> {
    #[cfg(mobile)]
    {
        Ok(PathBuf::from(
            call(app, "root", json!({}))?["path"]
                .as_str()
                .context("storage")?,
        ))
    }
    #[cfg(desktop)]
    {
        Ok(app.path().app_local_data_dir()?)
    }
}

pub fn init(app: &AppHandle) -> Result<(PathBuf, Vault)> {
    let default_root = default_data_root(app)?;
    #[cfg(desktop)]
    let root = crate::storage_loc::bootstrap::resolve(&default_root);
    #[cfg(mobile)]
    let root = default_root;
    let mut vault = vault(app);
    migrate_partition(
        app,
        &mut vault,
        root.join("personal/library.sqlite"),
        "device",
        ["gdrive", "onedrive", "webdav", "s3"]
            .map(|p| format!("byos_refresh_{p}"))
            .into(),
    )?;
    Ok((root, vault))
}

// An inactive account must not delay or prevent opening the device lock.
pub fn migrate_account(app: &AppHandle, root: &Path, vault: &mut Vault, scope: &str) -> Result<()> {
    ensure!(ps_db::safe_key(scope));
    let accounts = root.join("accounts");
    let dir = accounts.join(scope);
    ensure!(!accounts.is_symlink() && !dir.is_symlink());
    migrate_partition(
        app,
        vault,
        dir.join("account.sqlite"),
        &format!("acct:{scope}"),
        vec![format!("device_token_{scope}")],
    )
}

fn migrate_partition(
    app: &AppHandle,
    vault: &mut Vault,
    path: PathBuf,
    scope: &str,
    keys: Vec<String>,
) -> Result<()> {
    if path.try_exists()? {
        ensure!(path.is_file() && !path.is_symlink());
        ps_migration::migrate(&path, scope, || {
            let mut ok = true;
            for key in keys {
                if vault.get(&key)?.is_some() {
                    continue;
                }
                if let Some(token) = legacy(app, &key)? {
                    if ps_keystore::parse_legacy(&format!("capacitor-storage_{key}"), &token)
                        .is_err()
                    {
                        ok = false;
                        continue;
                    }
                    ok &=
                        ps_keystore::transfer(vault, &format!("capacitor-storage_{key}"), &token)?;
                    continue;
                }
                if key.starts_with("device_token_") {
                    ok = false
                }
            }
            Ok(ok)
        })?;
    }
    Ok(())
}
pub fn back_intercept(app: &AppHandle, enabled: bool) -> Result<V> {
    #[cfg(target_os = "android")]
    call(app, "backIntercept", json!({"enabled": enabled}))?;
    #[cfg(not(target_os = "android"))]
    let _ = (app, enabled);
    Ok(V::Null)
}

pub fn selection_menu(app: &AppHandle, enabled: bool) -> Result<V> {
    #[cfg(target_os = "android")]
    call(app, "selectionMenu", json!({"enabled": enabled}))?;
    #[cfg(target_os = "windows")]
    {
        let chrome = app.state::<DesktopChrome>();
        chrome
            .selection
            .store(enabled, std::sync::atomic::Ordering::Release);
        let status = chrome.menu.get();
        Ok(
            json!({"enabled":enabled,"installed":matches!(status,Some(Ok(()))),
            "error":status.and_then(|s| s.as_ref().err()),"pending":status.is_none()}),
        )
    }
    #[cfg(not(any(target_os = "android", target_os = "windows")))]
    let _ = (app, enabled);
    #[cfg(not(target_os = "windows"))]
    Ok(V::Null)
}

#[cfg(target_os = "ios")]
type PendingOAuth = std::sync::Mutex<Option<String>>;

#[cfg(any(mobile, test))]
pub(crate) fn mobile_oauth_nonce(url: &reqwest::Url) -> Option<String> {
    if !url.as_str().starts_with("com.powlshaw.app://oauth/gdrive?")
        && !url
            .as_str()
            .starts_with("com.powlshaw.app://oauth/onedrive?")
    {
        return None;
    }
    crate::sync::callback_result(url)
        .ok()
        .map(|(nonce, _)| nonce)
}

pub fn take_pending_oauth(app: &AppHandle, nonce: Option<&str>) -> Result<Option<String>> {
    #[cfg(mobile)]
    let matches = |raw: &str| {
        reqwest::Url::parse(raw)
            .ok()
            .and_then(|url| mobile_oauth_nonce(&url))
            .is_some_and(|received| nonce.is_none_or(|expected| received == expected))
    };
    #[cfg(target_os = "android")]
    {
        let result = call(app, "takePendingOAuth", json!({"nonce": nonce}))?;
        Ok(result["url"]
            .as_str()
            .filter(|raw| matches(raw))
            .map(str::to_owned))
    }
    #[cfg(target_os = "ios")]
    {
        let pending = app.state::<PendingOAuth>();
        let mut pending = pending.lock().map_err(|_| anyhow::anyhow!("locked"))?;
        Ok(pending.take_if(|raw| matches(raw)))
    }
    #[cfg(desktop)]
    {
        let _ = (app, nonce);
        Ok(None)
    }
}

const PENDING_OAUTH_KEY: &str = "byos_gdrive_pkce";
const OAUTH_TIMEOUT_MS: i64 = 300_000;

/// Return only the restart-safe public part of a pending OAuth attempt.
/// The PKCE verifier and all tokens remain in the personal partition.
pub(crate) fn pending_oauth_metadata(p: &ps_db::Partition) -> Result<Option<V>> {
    let state = crate::commands::get(p, PENDING_OAUTH_KEY, V::Null)?;
    let Some(nonce) = state["nonce"]
        .as_str()
        .filter(|value| !value.trim().is_empty())
    else {
        return Ok(None);
    };
    let Some(created_at_ms) = state["createdAtMs"].as_i64() else {
        return Ok(None);
    };
    let Some(expires_at_ms) = created_at_ms.checked_add(OAUTH_TIMEOUT_MS) else {
        return Ok(None);
    };
    Ok(Some(json!({"nonce": nonce, "expiresAtMs": expires_at_ms})))
}

fn valid_external_url(url: &str) -> bool {
    url.starts_with("https://")
        && !url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\'' | '"' | '<' | '>'))
        && (url.starts_with("https://powlshaw.com/")
            || url.starts_with("https://github.com/Tzimtzum414/PowlShaw/")
            || url.starts_with("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?")
            || url.starts_with("https://accounts.google.com/o/oauth2/"))
}

#[cfg(target_os = "windows")]
fn encode_wide_z(value: &str) -> Result<Vec<u16>> {
    ensure!(!value.contains('\0'));
    Ok(value.encode_utf16().chain(std::iter::once(0)).collect())
}

#[cfg(target_os = "windows")]
fn build_shell_execute_info(
    verb: &[u16],
    target: &[u16],
) -> windows_sys::Win32::UI::Shell::SHELLEXECUTEINFOW {
    use windows_sys::Win32::UI::Shell::{SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
        lpVerb: verb.as_ptr(),
        lpFile: target.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    }
}

#[cfg(target_os = "windows")]
fn open_external_url_windows_with<F>(url: &str, launch: F) -> Result<()>
where
    F: FnOnce(&mut windows_sys::Win32::UI::Shell::SHELLEXECUTEINFOW) -> Result<()>,
{
    let verb = encode_wide_z("open")?;
    let target = encode_wide_z(url)?;
    let mut info = build_shell_execute_info(&verb, &target);
    launch(&mut info)
}

#[cfg(target_os = "windows")]
fn open_external_url_windows(url: &str) -> Result<()> {
    use windows_sys::Win32::Foundation::{GetLastError, S_FALSE, S_OK};
    use windows_sys::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };
    use windows_sys::Win32::UI::Shell::ShellExecuteExW;

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: Paired with a successful CoInitializeEx on this thread.
                unsafe { CoUninitialize() };
            }
        }
    }

    // SAFETY: ShellExecuteExW may activate COM shell handlers; initialize STA on this
    // blocking worker thread and pass SEE_MASK_NOASYNC before CoUninitialize runs.
    let com = unsafe {
        CoInitializeEx(
            std::ptr::null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    };
    let _com_guard = ComGuard(com == S_OK || com == S_FALSE);

    open_external_url_windows_with(url, |info| {
        // SAFETY: `info.lpVerb` and `info.lpFile` point to NUL-terminated UTF-16 buffers
        // kept alive in `open_external_url_windows_with` for the duration of the call.
        let ok = unsafe { ShellExecuteExW(info) };
        if ok == 0 {
            let code = unsafe { GetLastError() };
            anyhow::bail!("shell_execute_failed:{code}");
        }
        Ok(())
    })
}

pub fn open_external_url(app: &AppHandle, url: &str) -> Result<V> {
    ensure!(valid_external_url(url));
    #[cfg(not(mobile))]
    let _ = app;
    #[cfg(mobile)]
    {
        call(app, "openUrl", json!({"key": url}))
    }
    #[cfg(target_os = "windows")]
    open_external_url_windows(url)?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(url).spawn()?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(url).spawn()?;
    #[cfg(not(mobile))]
    Ok(V::Null)
}

pub fn updates_cache_dir(app: &AppHandle, personal_dir: &Path) -> Result<PathBuf> {
    #[cfg(target_os = "android")]
    let dir = {
        let _ = personal_dir;
        app.path().cache_dir()?.join("updates")
    };
    #[cfg(not(target_os = "android"))]
    let dir = {
        let _ = app;
        personal_dir.join("updates")
    };
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub fn open_local_installer(app: &AppHandle, path: &Path) -> Result<V> {
    ensure!(path.symlink_metadata()?.is_file());
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    ensure!(matches!(ext.as_str(), "exe" | "apk" | "zip" | "deb"));
    let canonical = path.canonicalize()?;
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        let target = canonical.to_str().context("installer path")?;
        open_external_url_windows(target)?;
        Ok(json!({ "launched": true, "needsPermission": false, "mode": "installer" }))
    }
    #[cfg(target_os = "android")]
    {
        let target = canonical.to_str().context("installer path")?;
        let mut result = call(app, "installApk", json!({ "path": target }))?;
        if let Some(obj) = result.as_object_mut() {
            obj.entry("mode".to_owned())
                .or_insert_with(|| json!("installer"));
        }
        Ok(result)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        std::process::Command::new("open")
            .arg("-R")
            .arg(&canonical)
            .spawn()?;
        Ok(json!({ "launched": true, "needsPermission": false, "mode": "reveal" }))
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        let dir = canonical.parent().unwrap_or(&canonical);
        std::process::Command::new("xdg-open").arg(dir).spawn()?;
        Ok(json!({ "launched": true, "needsPermission": false, "mode": "reveal" }))
    }
    #[cfg(target_os = "ios")]
    {
        let _ = (app, canonical);
        Ok(
            json!({ "launched": false, "needsPermission": false, "sideloadRequired": true, "mode": "sideload" }),
        )
    }
}

#[cfg(desktop)]
#[derive(Default)]
pub struct DesktopChrome {
    window: std::sync::Mutex<(u64, Option<WindowSnapshot>)>,
    #[cfg(target_os = "windows")]
    selection: std::sync::Arc<std::sync::atomic::AtomicBool>,
    #[cfg(target_os = "windows")]
    menu: std::sync::Arc<std::sync::OnceLock<std::result::Result<(), String>>>,
}

#[cfg(desktop)]
struct WindowSnapshot {
    fullscreen: bool,
    maximized: bool,
    size: tauri::PhysicalSize<u32>,
    position: Option<tauri::PhysicalPosition<i32>>,
    changed: bool,
}

#[cfg(desktop)]
impl DesktopChrome {
    fn apply(&self, w: &tauri::WebviewWindow, state: &V) -> Result<()> {
        let mut guard = self.window.lock().map_err(|_| anyhow::anyhow!("window"))?;
        let (revision, restore) = &mut *guard;
        let next = state["revision"].as_u64().context("revision")?;
        if next < *revision {
            return Ok(());
        }
        *revision = next;
        if state["reader"] == true {
            if state["reconcile"] != true {
                return Ok(());
            }
            let current = w.is_fullscreen()?;
            if restore.is_none() {
                *restore = Some(WindowSnapshot {
                    fullscreen: current,
                    maximized: w.is_maximized()?,
                    size: w.inner_size()?,
                    // Some compositors do not expose global window coordinates.
                    position: w.outer_position().ok(),
                    changed: false,
                });
            }
            let desired = state["fullscreen"].as_bool().context("fullscreen")?;
            if desired != current {
                w.set_fullscreen(desired)?;
                if let Some(saved) = restore {
                    saved.changed = true;
                }
            }
        } else if let Some(saved) = restore.as_ref() {
            if w.is_fullscreen()? != saved.fullscreen {
                w.set_fullscreen(saved.fullscreen)?;
            }
            // Tauri restores the normal frame on exit. Repair only divergences,
            // never resize an ordinary window that stayed windowed throughout.
            if saved.changed && !saved.fullscreen && !w.is_fullscreen()? {
                if saved.maximized {
                    if !w.is_maximized()? {
                        w.maximize()?;
                    }
                } else {
                    if w.is_maximized()? {
                        w.unmaximize()?;
                    }
                    if w.inner_size()? != saved.size {
                        w.set_size(saved.size)?;
                    }
                    if let Some(position) = saved.position
                        && w.outer_position().is_ok_and(|current| current != position)
                    {
                        w.set_position(position)?;
                    }
                }
            }
            *restore = None;
        }
        Ok(())
    }
}

pub fn chrome_status(app: &AppHandle) -> Result<V> {
    #[cfg(mobile)]
    {
        Ok(call(app, "chromeStatus", json!({}))?["hidden"].clone())
    }
    #[cfg(desktop)]
    {
        Ok(json!(
            app.get_webview_window("main")
                .context("window")?
                .is_fullscreen()?
        ))
    }
}

#[cfg(any(target_os = "windows", test))]
fn suppress_menu(active: bool, editable: bool, selected_text: bool, has_selection: bool) -> bool {
    active && !editable && (selected_text || has_selection)
}

#[test]
fn preserve_editors_and_non_selection_menus() {
    for selected in [false, true] {
        for has in [false, true] {
            assert!(!suppress_menu(false, false, selected, has));
            assert!(!suppress_menu(true, true, selected, has));
            assert_eq!(suppress_menu(true, false, selected, has), selected || has);
        }
    }
}

#[cfg(target_os = "windows")]
pub fn install_selection_menu(app: &AppHandle) -> Result<()> {
    let chrome = app.state::<DesktopChrome>();
    let status = chrome.menu.clone();
    if let Err(error) = register_selection_menu(app, status) {
        chrome.menu.get_or_init(|| Err(error.to_string()));
        return Err(error);
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn register_selection_menu(
    app: &AppHandle,
    status: std::sync::Arc<std::sync::OnceLock<std::result::Result<(), String>>>,
) -> Result<()> {
    use webview2_com::{
        ContextMenuRequestedEventHandler,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_SELECTED_TEXT, ICoreWebView2_11,
        },
    };
    use windows_core::{BOOL, Interface};
    let w = app
        .get_webview_window("main")
        .context("selection menu: main window unavailable")?;
    let active = app.state::<DesktopChrome>().selection.clone();
    // SAFETY: WebView2 COM interfaces stay on the WebView UI thread. The
    // event source retains the handler, which owns only the atomic flag.
    w.with_webview(move |web| {
        let install = || -> Result<()> {
            unsafe {
                let core = web
                    .controller()
                    .CoreWebView2()
                    .and_then(|core| core.cast::<ICoreWebView2_11>())?;
                let handler = ContextMenuRequestedEventHandler::create(Box::new(move |_, args| {
                    let enabled = active.load(std::sync::atomic::Ordering::Acquire);
                    if enabled && let Some(args) = args {
                        let target = args.ContextMenuTarget()?;
                        let mut editable = BOOL::default();
                        let mut kind = Default::default();
                        target.IsEditable(&mut editable)?;
                        if editable.as_bool() {
                            return Ok(());
                        }
                        target.Kind(&mut kind)?;
                        let selected = kind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_SELECTED_TEXT;
                        let mut has = BOOL::default();
                        if !selected {
                            target.HasSelection(&mut has)?;
                        }
                        if suppress_menu(enabled, editable.as_bool(), selected, has.as_bool()) {
                            args.SetHandled(true)?;
                        }
                    }
                    Ok(())
                }));
                let mut token = 0;
                core.add_ContextMenuRequested(&handler, &mut token)?;
                Ok(())
            }
        };
        status.get_or_init(|| {
            install().map_err(|e| {
                eprintln!("WebView2 ContextMenuRequested: {e:#}");
                format!("{e:#}")
            })
        });
    })?;
    Ok(())
}

pub fn chrome(app: &AppHandle, state: &V) -> Result<V> {
    let hex = state["surfaceHex"].as_str().context("surface")?;
    ensure!(
        hex.len() == 7 && hex.starts_with('#') && hex[1..].bytes().all(|b| b.is_ascii_hexdigit())
    );
    #[cfg(mobile)]
    call(app, "chrome", state.clone())?;
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window("main") {
        app.state::<DesktopChrome>().apply(&w, state)?;
        let n = u32::from_str_radix(&hex[1..], 16)?;
        w.set_background_color(Some(tauri::window::Color(
            (n >> 16) as u8,
            (n >> 8) as u8,
            n as u8,
            255,
        )))?;
    }
    Ok(V::Null)
}

#[cfg(target_os = "android")]
pub fn descriptor(app: &AppHandle, uri: &str, op: &str) -> Result<File> {
    use std::os::fd::FromRawFd;
    let fd = i32::try_from(
        call(app, "descriptor", json!({"op":op,"key":uri}))?["fd"]
            .as_u64()
            .context("fd")?,
    )?;
    // The private Kotlin bridge transfers ownership using ParcelFileDescriptor.detachFd().
    Ok(unsafe { File::from_raw_fd(fd) })
}
/// Keep iOS access to a provider URL only for the lifetime of the file.
#[cfg(target_os = "ios")]
pub(crate) struct ScopedAccess<'a> {
    app: &'a AppHandle,
    file: Option<tauri_plugin_fs::FilePath>,
}
#[cfg(target_os = "ios")]
impl<'a> ScopedAccess<'a> {
    pub fn new(app: &'a AppHandle) -> Self {
        Self { app, file: None }
    }
    pub fn open(
        &mut self,
        file: tauri_plugin_fs::FilePath,
        opts: tauri_plugin_fs::OpenOptions,
    ) -> Result<File> {
        use tauri_plugin_fs::FsExt;
        if matches!(&file,tauri_plugin_fs::FilePath::Url(url) if url.scheme()=="file") {
            self.file = Some(file.clone());
        }
        Ok(self.app.fs().open(file, opts)?)
    }
}
#[cfg(target_os = "ios")]
impl Drop for ScopedAccess<'_> {
    fn drop(&mut self) {
        use tauri_plugin_fs::FsExt;
        if let Some(file) = self.file.take() {
            let _ = self.app.fs().stop_accessing_security_scoped_resource(file);
        }
    }
}
pub fn pick_backup(app: &AppHandle) -> Result<Option<File>> {
    #[cfg(target_os = "android")]
    {
        let pick = call(
            app,
            "pick",
            json!({"multiple":false,"folder":false,"persist":false}),
        )?;
        let Some(uri) = pick["files"][0]["uri"].as_str() else {
            return Ok(None);
        };
        descriptor(app, uri, "r").map(Some)
    }
    #[cfg(not(target_os = "android"))]
    {
        let dialog = app.dialog().file();
        #[cfg(desktop)]
        let dialog = dialog.add_filter("PowlShaw", &["psv3", "psbak", "zip"]);
        #[cfg(target_os = "ios")]
        let dialog = dialog.set_file_access_mode(tauri_plugin_dialog::FileAccessMode::Copy);
        let Some(file) = dialog.blocking_pick_file() else {
            return Ok(None);
        };
        Ok(Some(File::open(file.into_path()?)?))
    }
}

// Journal::export borrows the writer. Only the owner's explicit flush after a
// successful export publishes it. Dropping an unfinished export removes staging.
pub struct BackupFile {
    file: File,
    publish: Option<Box<dyn FnOnce() -> Result<()>>>,
    verified: Option<std::fs::Metadata>,
}

impl Write for &mut BackupFile {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.publish.is_none() {
            return Err(std::io::Error::other("backup already closed"));
        }
        self.file.write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

impl BackupFile {
    #[cfg(desktop)]
    fn beside(destination: PathBuf) -> Result<Self> {
        let parent = destination.parent().context("backup directory")?;
        let (file, stage) = tempfile::NamedTempFile::new_in(parent)?.into_parts();
        Ok(Self {
            file,
            verified: None,
            publish: Some(Box::new(move || {
                stage.persist(destination)?;
                Ok(())
            })),
        })
    }

    /// Text exports share the staging and the system picker, not the PSV3 checks.
    fn publish_text(mut self, text: &str) -> Result<()> {
        let publish = self.publish.take().context("already closed")?;
        self.file.write_all(text.as_bytes())?;
        self.file.sync_all()?;
        publish()
    }

    pub fn metadata(&self) -> std::io::Result<std::fs::Metadata> {
        match &self.verified {
            Some(metadata) => Ok(metadata.clone()),
            None => self.file.metadata(),
        }
    }

    pub fn flush(&mut self) -> Result<()> {
        use std::io::{BufReader, Read, Seek};
        let publish = self.publish.take().context("backup already closed")?;
        self.file.flush()?;
        self.file.sync_all()?;
        let metadata = self.file.metadata()?;
        ensure!(metadata.len() <= ps_sync_byos::MAX_BACKUP_EXPANDED);
        self.file.rewind()?;
        // Walk the PSV3 record boundaries, including both terminators. Skip
        // large originals without reading a second copy into memory.
        let mut reader = BufReader::new(&mut self.file);
        let mut word = [0; 4];
        reader.read_exact(&mut word)?;
        ensure!(&word == b"PSV3", "invalid backup");
        // Mirror Journal::restore's private record, metadata and book limits.
        let mut records = 0;
        let mut record_bytes = 0u64;
        loop {
            reader.read_exact(&mut word)?;
            let len = u32::from_be_bytes(word);
            if len == 0 {
                break;
            }
            ensure!(len as usize <= ps_sync_byos::MAX_SEGMENT);
            records += 1;
            record_bytes += u64::from(len) + 4;
            ensure!(records <= 100_000 && record_bytes <= 128 << 20);
            reader.seek_relative(i64::from(len))?;
        }
        let mut books = 0;
        loop {
            let mut size = [0; 8];
            reader.read_exact(&mut size)?;
            let len = u64::from_be_bytes(size);
            if len == 0 {
                break;
            }
            books += 1;
            ensure!(books <= 4096 && len <= ps_importer::MAX);
            reader.seek_relative(len as i64)?;
        }
        ensure!(reader.read(&mut word)? == 0, "trailing backup data");
        publish()?;
        self.verified = Some(metadata);
        Ok(())
    }
}

#[derive(Debug)]
struct SaveCancelled;

impl std::fmt::Display for SaveCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("save_cancelled")
    }
}

impl std::error::Error for SaveCancelled {}

fn is_save_cancelled(error: &anyhow::Error) -> bool {
    error.downcast_ref::<SaveCancelled>().is_some()
        || error.chain().any(|cause| {
            matches!(
                cause.to_string().trim().to_ascii_lowercase().as_str(),
                "backup export cancelled"
                    | "backup export canceled"
                    | "plugin rejected invoke: backup export cancelled"
                    | "plugin rejected invoke: backup export canceled"
                    | "cancelled"
                    | "canceled"
                    | "user_cancelled"
                    | "user_canceled"
            )
        })
}

fn verify_notes_export_access(
    client: Option<&crate::commands::Client>,
    book_id: Option<&str>,
    scope_key: Option<&str>,
) -> Result<()> {
    if book_id.is_none() && scope_key.is_none() {
        return Ok(());
    }
    let client = client.context("notes export context")?;
    let active_scope = client
        .account
        .as_ref()
        .map(|partition| partition.scope.as_str())
        .unwrap_or("device");
    if active_scope != "device" {
        ensure!(!client.cached_session()?.is_null(), "account unavailable");
    }
    if let Some(scope_key) = scope_key {
        ensure!(
            !scope_key.trim().is_empty()
                && (scope_key == active_scope
                    || scope_key == active_scope.strip_prefix("acct:").unwrap_or(active_scope))
        );
    }
    if let Some(book_id) = book_id {
        let partition = client.part(book_id)?;
        if let Some(scope_key) = scope_key {
            ensure!(
                scope_key == partition.scope
                    || scope_key
                        == partition
                            .scope
                            .strip_prefix("acct:")
                            .unwrap_or(&partition.scope)
            );
        }
    }
    Ok(())
}

/// Resolve every ID in the requested partition, never trusting IPC text.
pub(crate) fn notes_snapshot(c: &crate::commands::Client, args: &V) -> Result<Vec<V>> {
    use crate::commands::text;
    let records = args["records"]
        .as_array()
        .filter(|r| !r.is_empty() && r.len() <= 5000)
        .context("records")?;
    let mut output = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut quote_chars = 0usize;
    let mut size = 0;
    let public = match args.get("public") {
        None => false,
        Some(value) => value.as_bool().context("public")?,
    };
    let fields = args
        .get("fields")
        .map(|fields| fields.as_array().context("fields"))
        .transpose()?;
    if let Some(fields) = fields {
        ensure!(
            !fields.is_empty()
                && fields.iter().all(|field| matches!(
                    field.as_str(),
                    Some(
                        "id" | "bookId"
                            | "kind"
                            | "visibility"
                            | "title"
                            | "quote"
                            | "note"
                            | "updatedAt"
                    )
                )),
            "invalid fields"
        );
    }
    for item in records {
        let scope = match item["partition"].as_str() {
            Some("personal") if item["scopeKey"].is_null() => "device",
            Some("personal") if item["scopeKey"] == "device" => "device",
            Some("account") if item["scopeKey"] != "device" => text(item, "scopeKey")?,
            None if item["partition"].is_null() => text(item, "scopeKey")?,
            _ => anyhow::bail!("invalid partition"),
        };
        let id = text(item, "id")?;
        let kind = item["kind"].as_str().unwrap_or("mark");
        ensure!(seen.insert((scope, id, kind)), "duplicate record");
        let p = if scope == "device" {
            &c.personal
        } else {
            let p = c.account.as_ref().context("account unavailable")?;
            ensure!(
                !c.cached_session()?.is_null()
                    && (p.scope == scope || p.scope.strip_prefix("acct:") == Some(scope)),
                "account changed"
            );
            p
        };
        let sql = match kind {
            "mark" => {
                "SELECT m.book_id,m.kind,CASE WHEN json_extract(m.locator_json,'$.publicationStatus')='unpublished' THEN 'private_self' ELSE m.visibility END,coalesce(b.title,m.origin_label,''),m.quote,m.note,m.updated_at FROM marks m LEFT JOIN local_books b ON b.id=m.book_id WHERE m.id=?1 AND m.scope_key=?2 AND m.owned=1 AND m.state='active'"
            }
            "bookmark" => {
                "SELECT b.id,'bookmark','private_self',b.title,m.excerpt,m.chapter_title,m.created_at FROM bookmarks m JOIN local_books b ON b.id=m.book_id WHERE m.id=?1 AND b.scope_key=?2"
            }
            _ => anyhow::bail!("invalid record type"),
        };
        let mut row = p.db.query_row(sql, rusqlite::params![id, p.scope], |r| {
            Ok(json!({
                "id":id,"bookId":r.get::<_,Option<String>>(0)?,"kind":r.get::<_,String>(1)?,
                "visibility":r.get::<_,String>(2)?,"title":r.get::<_,String>(3)?,
                "quote":r.get::<_,Option<String>>(4)?,"note":r.get::<_,Option<String>>(5)?,
                "updatedAt":r.get::<_,i64>(6)?
            }))
        })?;
        if let Some(book) = row["bookId"].as_str() {
            ensure!(
                c.part(book)?.scope == p.scope && !p.is_book_denied(book)?,
                "book unavailable"
            );
        } else if p.scope != "device" {
            ensure!(
                row["quote"].is_null() && row["visibility"] == "private_self",
                "book unavailable"
            );
            row["title"] = V::Null;
        }
        ensure!(!public || row["visibility"] == "public", "private record");
        let public_quote = public || row["visibility"] == "public";
        if let Some(fields) = fields {
            row.as_object_mut()
                .context("row")?
                .retain(|k, _| fields.iter().any(|f| f == k));
        }
        if public_quote {
            quote_chars += row["quote"]
                .as_str()
                .map_or(0, |v| v.encode_utf16().count());
        }
        ensure!(quote_chars <= 1000, "public quote limit");
        size += serde_json::to_vec(&row)?.len();
        ensure!(size <= 16 << 20, "snapshot too large");
        output.push(row);
    }
    Ok(output)
}

pub fn export_notes_snapshot(app: &AppHandle, c: &crate::commands::Client, args: &V) -> Result<V> {
    let ext = match args["format"].as_str() {
        Some("markdown" | "md") => "md",
        Some("txt") => "txt",
        Some("json") => "json",
        _ => anyhow::bail!("format"),
    };
    notes_snapshot(c, args)?;
    let name = format!("powlshaw-notes-{}.{ext}", &crate::commands::now()[..10]);
    let mut file = match backup_file(app, &name) {
        Ok(file) => file,
        Err(e) if is_save_cancelled(&e) => {
            return Ok(json!({"status":"cancelled","cancelled":true}));
        }
        Err(e) => return Err(e),
    };
    // Picker can outlive the session. Resolve IDs again after it returns.
    let rows = app
        .state::<crate::State>()
        .active(&c.reconciler, |live| notes_snapshot(live, args))?;
    let body = if ext == "json" {
        serde_json::to_string_pretty(&rows)?
    } else {
        let mut text = String::new();
        for row in &rows {
            for (key, label) in [
                ("title", "书名"),
                ("quote", "引文"),
                ("note", "笔记"),
                ("kind", "类型"),
                ("updatedAt", "时间"),
                ("id", "编号"),
                ("bookId", "书籍编号"),
                ("visibility", "可见性"),
            ] {
                if row[key].is_null() {
                    continue;
                }
                let raw = row[key]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| row[key].to_string());
                let value = if ext == "md" {
                    raw.replace('&', "&amp;")
                        .replace('<', "&lt;")
                        .replace('[', "&#91;")
                        .replace(']', "&#93;")
                } else {
                    raw
                };
                text.push_str(&format!("{label}　{value}\n"));
            }
            text.push('\n');
        }
        text
    };
    file.file.write_all(body.as_bytes())?;
    file.file.sync_all()?;
    app.state::<crate::State>().active(&c.reconciler, |live| {
        ensure!(notes_snapshot(live, args)? == rows, "snapshot changed");
        Ok(())
    })?;
    // On mobile publication opens a system picker. Never keep the client mutex while it is visible.
    match file.publish.take().context("already closed")?() {
        Ok(()) => {
            Ok(json!({"status":"saved","filename":name,"count":rows.len(),"cancelled":false}))
        }
        Err(e) if is_save_cancelled(&e) => Ok(json!({"status":"cancelled","cancelled":true})),
        Err(e) => Err(e),
    }
}

pub fn save_notes(app: &AppHandle, name: &str, markdown: &str) -> Result<V> {
    save_notes_with_context(app, name, markdown, None, None, None)
}

pub fn save_notes_with_context(
    app: &AppHandle,
    name: &str,
    markdown: &str,
    client: Option<&crate::commands::Client>,
    book_id: Option<&str>,
    scope_key: Option<&str>,
) -> Result<V> {
    verify_notes_export_access(client, book_id, scope_key)?;
    match backup_file(app, name).and_then(|file| file.publish_text(markdown)) {
        Ok(()) => Ok(json!({"filename":name})),
        Err(error) if is_save_cancelled(&error) => Ok(V::Null),
        Err(error) => Err(error),
    }
}

pub fn backup_file(app: &AppHandle, name: &str) -> Result<BackupFile> {
    #[cfg(desktop)]
    {
        let destination = app
            .dialog()
            .file()
            .set_file_name(name)
            .blocking_save_file()
            .ok_or_else(|| anyhow::Error::new(SaveCancelled))?
            .into_path()?;
        BackupFile::beside(destination)
    }
    #[cfg(mobile)]
    {
        ensure!(Path::new(name).file_name().and_then(|s| s.to_str()) == Some(name));
        let root = call(app, "root", json!({}))?;
        let stage = tempfile::Builder::new()
            .prefix(".backup-")
            .tempdir_in(root["path"].as_str().context("storage")?)?;
        let file = File::create_new(stage.path().join(name))?;
        let app = app.clone();
        let name = name.to_owned();
        Ok(BackupFile {
            file,
            verified: None,
            publish: Some(Box::new(move || {
                call(
                    &app,
                    "exportBackup",
                    json!({"path":stage.path().join(name)}),
                )?;
                Ok(())
            })),
        })
    }
}

// The mobile picker stages a private copy on the partition's filesystem. Give
// it a permanent name without replacing an existing original or copying it twice.
fn keep_staged_copy(
    p: &mut ps_db::Partition,
    path: &Path,
    id: &str,
    fingerprint: &str,
    size: u64,
) -> Result<()> {
    ensure!(p.scope == "device" && ps_db::safe_key(id));
    ensure!(path.starts_with(&p.dir) && !path.is_symlink() && path.is_file());
    ensure!(!p.dir.join("originals").is_symlink());
    std::fs::OpenOptions::new()
        .write(true)
        .open(path)?
        .sync_all()?;
    let tx = p.db.transaction()?;
    let format: String = tx.query_row(
        "SELECT format FROM local_books WHERE id=? AND stable_identity=?
         AND storage_mode='link' AND availability='ready'",
        [id, fingerprint],
        |row| row.get(0),
    )?;
    ensure!(ps_db::safe_key(&format));
    let ext = if format == "FIXED_EPUB" {
        "EPUB"
    } else {
        format.as_str()
    };
    let relative = format!("originals/{id}.{ext}");
    let destination = p.dir.join(&relative);
    tx.execute(
        "INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state)
         VALUES(?1,?1,'source_book',?2,?3,?4,'application/octet-stream','ready')",
        rusqlite::params![id, relative, size, fingerprint],
    )?;
    ensure!(
        tx.execute(
            "UPDATE file_bindings SET uri=?,fingerprint=?,status='ready',permission_ref=NULL,
             modified_ns=NULL WHERE book_id=?",
            rusqlite::params![relative, fingerprint, id],
        )? == 1
    );
    tx.execute(
        "UPDATE local_books SET storage_mode='copy',file_size_bytes=?,local_file_released=0 WHERE id=?",
        rusqlite::params![size, id],
    )?;
    std::fs::hard_link(path, &destination)?;
    if let Err(error) = tx.commit() {
        let _ = std::fs::remove_file(destination);
        return Err(error.into());
    }
    Ok(())
}

fn import_one(
    p: &mut ps_db::Partition,
    path: &Path,
    link: bool,
    relink: Option<&str>,
    mobile_uri: Option<&str>,
) -> Result<String> {
    use sha2::{Digest, Sha256};
    if let Some(id) = relink {
        use std::io::Read;
        ensure!(!path.is_symlink() && path.is_file());
        let mut digest = Sha256::new();
        let size = std::io::copy(
            &mut File::open(path)?.take(ps_importer::MAX + 1),
            &mut digest,
        )?;
        ensure!(size <= ps_importer::MAX, "import_file_too_large");
        let fingerprint = format!("sha256:{:x}:{size}", digest.finalize());
        let ready_link: bool = p.db.query_row(
            "SELECT storage_mode='link' AND availability='ready' FROM local_books
             WHERE id=? AND stable_identity=?",
            [id, &fingerprint],
            |row| row.get(0),
        )?;
        if !ready_link {
            use rusqlite::OptionalExtension;
            // A missing managed original can be restored without replacing its
            // spine or importing another book. Never clobber an existing file.
            let managed: Option<String> =
                p.db.query_row(
                    "SELECT a.relative_path FROM local_books b JOIN assets a ON a.book_id=b.id
                 JOIN file_bindings f ON f.book_id=b.id AND f.uri=a.relative_path
                 WHERE b.id=? AND b.availability='ready' AND b.storage_mode='copy'
                 AND b.format IN ('EPUB','FIXED_EPUB') AND a.kind='source_book' AND a.digest=?",
                    rusqlite::params![id, fingerprint],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(rel) = managed {
                let dest = p.dir.join(&rel);
                ensure!(
                    dest.parent() == Some(p.dir.join("originals").as_path())
                        && !p.dir.join("originals").is_symlink()
                );
                if !dest.try_exists()? {
                    let mut tmp = tempfile::NamedTempFile::new_in(&p.dir)?;
                    std::io::copy(&mut File::open(path)?.take(size + 1), &mut tmp)?;
                    use std::io::Seek;
                    tmp.rewind()?;
                    let mut check = Sha256::new();
                    ensure!(
                        std::io::copy(&mut tmp, &mut check)? == size
                            && format!("sha256:{:x}:{size}", check.finalize()) == fingerprint
                    );
                    tmp.persist_noclobber(dest)?;
                }
                p.db.execute(
                    "UPDATE file_bindings SET status='ready' WHERE book_id=?",
                    [id],
                )?;
                return Ok(id.into());
            }
        }
        if ready_link {
            if link {
                let uri = mobile_uri
                    .or_else(|| path.to_str())
                    .context("path encoding")?;
                ensure!(p.db.execute(
                    "UPDATE file_bindings SET uri=?,status='ready',fingerprint=?,modified_ns=NULL
                     WHERE book_id=?",
                    rusqlite::params![uri, fingerprint, id],
                )? == 1);
            } else {
                keep_staged_copy(p, path, id, &fingerprint, size)?;
            }
            return Ok(id.into());
        }
    }
    let id = ps_importer::import(
        p,
        path,
        if link {
            ps_importer::Mode::Link
        } else {
            ps_importer::Mode::Copy
        },
    )?;
    if link && let Some(uri) = mobile_uri {
        let staged = path.canonicalize()?;
        p.db.execute(
            "UPDATE file_bindings SET uri=? WHERE book_id=? AND uri=?",
            rusqlite::params![uri, id, staged.to_str()],
        )?;
    }
    Ok(id)
}

// A picker copy is temporary. Keep only an originals/ binding, even when
// reselecting a book linked by a previous build without a security bookmark.
#[cfg(any(target_os = "ios", all(test, desktop)))]
fn import_ios_copy(p: &mut ps_db::Partition, path: &Path, relink: Option<&str>) -> Result<String> {
    use std::io::Read;
    ensure!(path.is_absolute() && path.is_file() && !path.is_symlink());
    let id = if let Some(id) = relink {
        id.to_owned()
    } else {
        let id = ps_importer::import(p, path, ps_importer::Mode::Copy)?;
        let copied: bool = p.db.query_row(
            "SELECT storage_mode='copy' FROM local_books WHERE id=?",
            [&id],
            |row| row.get(0),
        )?;
        if copied {
            return Ok(id);
        }
        id
    };
    let tmp = tempfile::tempdir_in(&p.dir)?;
    let staged = tmp.path().join(path.file_name().context("filename")?);
    ensure!(
        std::io::copy(
            &mut File::open(path)?.take(ps_importer::MAX + 1),
            &mut File::create_new(&staged)?
        )? <= ps_importer::MAX,
        "import_file_too_large"
    );
    import_one(p, &staged, false, Some(&id), None)
}

pub(crate) fn import_error_code(error: &anyhow::Error) -> &'static str {
    let message = format!("{error:#}");
    if message.contains("import_directory_unsupported") {
        "import_directory_unsupported"
    } else if message.contains("import_file_too_large") {
        "import_file_too_large"
    } else if message.contains("import_drm_protected") {
        "import_drm_protected"
    } else if message.contains("import_empty_file")
        || message.contains("no chapters")
        || message.contains("no readable pages")
    {
        "import_empty_file"
    } else if message.contains("permission")
        || message.contains("Permission denied")
        || error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied)
    {
        "import_permission_denied"
    } else {
        "import_unsupported_format"
    }
}
#[derive(Default)]
pub(crate) struct Picked {
    pub ids: Vec<String>,
    pub root: Option<String>,
    pub failures: Vec<V>,
    seen: std::collections::HashSet<String>,
}
impl Picked {
    pub(crate) fn record(
        &mut self,
        name: &str,
        result: Result<String>,
        single: bool,
    ) -> Result<()> {
        match result {
            Ok(id) if self.seen.insert(id.clone()) => self.ids.push(id),
            // The shelf projection returns only one row for identical content.
            Ok(_) => self
                .failures
                .push(json!({"name":failure_name(name),"reason":"import_duplicate"})),
            Err(error) if single => return Err(error),
            Err(error) => self.failures.push(failure(name, &error)),
        }
        Ok(())
    }
}
fn failure_name(name: &str) -> String {
    let leaf = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let name = leaf
        .chars()
        .filter(|c| !c.is_control())
        .take(180)
        .collect::<String>();
    if name.is_empty() {
        "文件".into()
    } else {
        name
    }
}
fn failure(name: &str, error: &anyhow::Error) -> V {
    json!({"name":failure_name(name),"reason":import_error_code(error)})
}

fn font_batch(items: impl Iterator<Item = (String, Result<V>)>) -> V {
    let mut fonts = Vec::new();
    let mut failures = Vec::new();
    for (name, result) in items {
        match result {
            Ok(font) => fonts.push(font),
            Err(error) => {
                let reason = match error.to_string().as_str() {
                    "extension" | "font format" => "不支持此字体格式",
                    "invalid font size" => "字体文件不完整或超过 96 MiB",
                    "invalid font header" => "字体文件损坏或格式不符",
                    "import_permission_denied" => "没有读取权限，请重新选择",
                    _ => "无法导入字体，请检查文件和剩余空间",
                };
                failures.push(json!({"name":failure_name(&name),"reason":reason}));
            }
        }
    }
    json!({"fonts":fonts,"failures":failures})
}

#[cfg(not(target_os = "android"))]
pub(crate) fn import_font_paths(
    c: &mut crate::commands::Client,
    paths: impl Iterator<Item = Result<PathBuf>>,
) -> V {
    font_batch(paths.map(|path| {
        let Ok(path) = path else {
            return (
                String::new(),
                Err(anyhow::anyhow!("import_permission_denied")),
            );
        };
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let result = path
            .to_str()
            .context("filename")
            .and_then(|s| crate::media::fonts_import_from_path(c, s));
        (name, result)
    }))
}

pub fn fonts_import_picker(app: &AppHandle, c: &mut crate::commands::Client) -> Result<V> {
    #[cfg(not(target_os = "android"))]
    {
        let dialog = app.dialog().file();
        #[cfg(desktop)]
        let dialog = dialog.add_filter("Fonts", &["ttf", "otf", "woff", "woff2", "ttc"]);
        #[cfg(target_os = "ios")]
        let dialog = dialog.set_file_access_mode(tauri_plugin_dialog::FileAccessMode::Copy);
        let files = dialog.blocking_pick_files().unwrap_or_default();
        Ok(import_font_paths(
            c,
            files
                .into_iter()
                .map(|file| file.into_path().map_err(Into::into)),
        ))
    }
    #[cfg(target_os = "android")]
    {
        let selected = call(
            app,
            "pick",
            json!({"multiple":true,"folder":false,"persist":false}),
        )?;
        let items = selected["files"].as_array().context("files")?;
        Ok(font_batch(items.iter().map(|item| {
            let name = item["name"].as_str().unwrap_or("文件");
            let result = item["uri"]
                .as_str()
                .filter(|uri| !uri.contains(['\n', '\r', '\0']))
                .context("import_permission_denied")
                .and_then(|uri| descriptor(app, uri, "r").context("import_permission_denied"))
                .and_then(|file| crate::media::import_font_stream(c, name, file));
            (name.to_owned(), result)
        })))
    }
}
pub fn pick(
    app: &AppHandle,
    p: &mut ps_db::Partition,
    folder: bool,
    link: bool,
    relink: Option<&str>,
) -> Result<Picked> {
    let mut batch = Picked::default();
    #[cfg(not(target_os = "ios"))]
    let link = link || relink.is_some();
    #[cfg(target_os = "ios")]
    {
        let _ = link;
        ensure!(!folder, "import_directory_unsupported");
    }
    #[cfg(not(target_os = "android"))]
    {
        let dialog = app.dialog().file();
        #[cfg(desktop)]
        if folder {
            let Some(path) = dialog.blocking_pick_folder() else {
                return Ok(batch);
            };
            let root = path.into_path()?;
            let report = ps_importer::scan_report(p, &root, false)?;
            batch.root = Some(root.canonicalize()?.to_string_lossy().into_owned());
            batch.ids = report.imported;
            batch.failures = report
                .failures
                .into_iter()
                .map(|(name, error)| failure(&name, &error))
                .collect();
            return Ok(batch);
        }
        #[cfg(target_os = "ios")]
        let dialog = dialog.set_file_access_mode(tauri_plugin_dialog::FileAccessMode::Copy);
        #[cfg(desktop)]
        let dialog = dialog.add_filter(
            "Books",
            &["epub", "md", "txt", "cbz", "zip", "mobi", "azw3"],
        );
        let files = if relink.is_some() {
            dialog.blocking_pick_file().into_iter().collect()
        } else {
            dialog.blocking_pick_files().unwrap_or_default()
        };
        if relink.is_some() && files.is_empty() {
            anyhow::bail!("import_cancelled");
        }
        for file in files {
            let mut name = String::new();
            // into_path decodes file:// URLs exactly once and preserves plain paths.
            let result = file
                .into_path()
                .map_err(anyhow::Error::from)
                .and_then(|path| {
                    name = path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned();
                    #[cfg(desktop)]
                    {
                        import_one(p, &path, link, relink, None)
                    }
                    #[cfg(target_os = "ios")]
                    {
                        import_ios_copy(p, &path, relink)
                    }
                });
            batch.record(&name, result, relink.is_some())?;
        }
        Ok(batch)
    }
    #[cfg(target_os = "android")]
    {
        use std::io::Read;
        let selected = call(
            app,
            "pick",
            json!({"multiple":relink.is_none(),"folder":folder,"persist":link||folder}),
        )?;
        let Some(items) = selected["files"].as_array() else {
            if relink.is_some() {
                anyhow::bail!("import_cancelled");
            }
            return Ok(batch);
        };
        if relink.is_some() && items.is_empty() {
            anyhow::bail!("import_cancelled");
        }
        for item in items {
            let result = (|| -> Result<String> {
                let uri = item["uri"].as_str().context("import_permission_denied")?;
                ensure!(
                    !uri.contains(['\n', '\r', '\0']),
                    "import_permission_denied"
                );
                let name = item["name"]
                    .as_str()
                    .unwrap_or("book.bin")
                    .rsplit(['/', '\\'])
                    .next()
                    .filter(|name| !name.is_empty())
                    .unwrap_or("book.bin");
                let name = name.replace(':', "_");
                let file = descriptor(app, uri, "r").context("import_permission_denied")?;
                let tmp = tempfile::tempdir_in(&p.dir)?;
                let path = tmp.path().join(name);
                ensure!(
                    std::io::copy(
                        &mut file.take(ps_importer::MAX + 1),
                        &mut File::create(&path)?
                    )? <= ps_importer::MAX,
                    "import_file_too_large"
                );
                let persisted = item["persisted"].as_bool().unwrap_or(false);
                import_one(p, &path, link && persisted, relink, Some(uri))
            })();
            batch.record(
                item["name"].as_str().unwrap_or(""),
                result,
                relink.is_some(),
            )?;
        }
        batch.root = selected["root"].as_str().map(str::to_owned);
        Ok(batch)
    }
}

const MAX_SUBMIT_BYTES: u64 = 100 * 1024 * 1024;

pub(crate) fn submit_mime_for_filename(filename: &str) -> Option<&'static str> {
    let ext = Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)?;
    match ext.as_str() {
        "epub" => Some("application/epub+zip"),
        "txt" => Some("text/plain"),
        "md" | "markdown" => Some("text/markdown"),
        "cbz" => Some("application/vnd.comicbook+zip"),
        "zip" => Some("application/zip"),
        "mobi" => Some("application/x-mobipocket-ebook"),
        "azw3" => Some("application/vnd.amazon.ebook"),
        _ => None,
    }
}

fn title_from_filename(filename: &str) -> String {
    Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("未命名书目")
        .chars()
        .take(120)
        .collect()
}

pub fn pick_coreading_source(app: &AppHandle, dir: &Path) -> Result<V> {
    #[cfg(not(target_os = "android"))]
    {
        let _ = dir;
        let dialog = app.dialog().file();
        #[cfg(target_os = "ios")]
        let dialog = dialog.set_file_access_mode(tauri_plugin_dialog::FileAccessMode::Copy);
        #[cfg(desktop)]
        let dialog = dialog.add_filter(
            "共读书目",
            &[
                "epub", "txt", "md", "markdown", "cbz", "zip", "mobi", "azw3",
            ],
        );
        let Some(file) = dialog.blocking_pick_file() else {
            return Ok(V::Null);
        };
        let path = file.into_path().map_err(anyhow::Error::from)?;
        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("book.epub")
            .to_owned();
        let Some(mime) = submit_mime_for_filename(&filename) else {
            return Err(crate::remote::ApiError("unsupported_format".into()).into());
        };
        let meta = std::fs::metadata(&path)?;
        ensure!(meta.is_file(), "source_missing");
        if meta.len() == 0 || meta.len() > MAX_SUBMIT_BYTES {
            return Err(crate::remote::ApiError("file_too_large".into()).into());
        }
        Ok(json!({
            "path": path.to_string_lossy(),
            "filename": filename,
            "title": title_from_filename(&filename),
            "author": "",
            "mimeType": mime,
            "byteLength": meta.len(),
        }))
    }
    #[cfg(target_os = "android")]
    {
        use std::io::Read;
        let selected = call(
            app,
            "pick",
            json!({"multiple": false, "folder": false, "persist": false}),
        )?;
        let Some(item) = selected["files"].as_array().and_then(|arr| arr.first()) else {
            return Ok(V::Null);
        };
        let uri = item["uri"].as_str().context("import_permission_denied")?;
        ensure!(
            !uri.contains(['\n', '\r', '\0']),
            "import_permission_denied"
        );
        let filename = item["name"]
            .as_str()
            .unwrap_or("book.epub")
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("book.epub")
            .replace(':', "_");
        let Some(mime) = submit_mime_for_filename(&filename) else {
            return Err(crate::remote::ApiError("unsupported_format".into()).into());
        };
        let stage_dir = dir.join("submit-staging");
        std::fs::create_dir_all(&stage_dir)?;
        let staged = stage_dir.join(format!("{}-{}", uuid::Uuid::new_v4(), filename));
        let file = descriptor(app, uri, "r").context("import_permission_denied")?;
        let written = std::io::copy(
            &mut file.take(MAX_SUBMIT_BYTES + 1),
            &mut File::create(&staged)?,
        )?;
        if written == 0 || written > MAX_SUBMIT_BYTES {
            let _ = std::fs::remove_file(&staged);
            return Err(crate::remote::ApiError("file_too_large".into()).into());
        }
        Ok(json!({
            "path": staged.to_string_lossy(),
            "filename": filename,
            "title": title_from_filename(&filename),
            "author": "",
            "mimeType": mime,
            "byteLength": written,
        }))
    }
}

pub fn volume_turn(app: &AppHandle, enabled: bool) -> Result<V> {
    #[cfg(target_os = "android")]
    call(app, "volumeTurn", json!({"enabled":enabled}))?;
    #[cfg(not(target_os = "android"))]
    let _ = (app, enabled);
    Ok(V::Null)
}

pub(crate) fn png_payload(
    filename: &str,
    base64_png: &str,
    book_key: Option<&str>,
    scope_key: Option<&str>,
) -> V {
    let mut payload = json!({"filename":filename,"base64Png":base64_png});
    for (key, value) in [("bookKey", book_key), ("scopeKey", scope_key)] {
        if let Some(value) = value.filter(|s| !s.trim().is_empty()) {
            payload[key] = json!(value);
        }
    }
    payload
}

// The queue check is only an optimization. Serialize revocation with the actual
// OS handoff, never with PNG decoding, file I/O, or the lifetime of a sheet.
#[derive(Default)]
pub(crate) struct ShareFence {
    generation: std::sync::atomic::AtomicU64,
    handoff: std::sync::Mutex<()>,
}

impl ShareFence {
    pub(crate) fn current(&self) -> u64 {
        self.generation.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub(crate) fn invalidate(&self) -> u64 {
        let _guard = self.handoff.lock().unwrap_or_else(|e| e.into_inner());
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    #[cfg(any(mobile, test))]
    pub(crate) fn authorize(&self, generation: u64) -> Option<std::sync::MutexGuard<'_, ()>> {
        let guard = self.handoff.try_lock().ok()?;
        (generation == self.current()).then_some(guard)
    }
}

#[cfg(any(mobile, test))]
pub(crate) static SHARE_FENCE: ShareFence = ShareFence {
    generation: std::sync::atomic::AtomicU64::new(0),
    handoff: std::sync::Mutex::new(()),
};

#[cfg(any(mobile, test))]
pub(crate) mod handoff {
    // Both native plugins enter and leave synchronously on the main thread.
    // Keep the guard in Rust so it cannot cross threads or be forged by IPC.
    thread_local! {
        static ACTIVE: std::cell::Cell<Option<std::sync::MutexGuard<'static, ()>>> = const { std::cell::Cell::new(None) };
    }

    #[cfg_attr(target_os = "ios", unsafe(no_mangle))]
    pub extern "C" fn ps_begin_png(generation: u64) -> bool {
        let Some(guard) = super::SHARE_FENCE.authorize(generation) else {
            return false;
        };
        ACTIVE.set(Some(guard));
        true
    }

    #[cfg_attr(target_os = "ios", unsafe(no_mangle))]
    pub extern "C" fn ps_end_png() {
        ACTIVE.set(None);
    }

    #[cfg(target_os = "android")]
    #[unsafe(export_name = "Java_com_powlshaw_app_SystemChromePlugin_beginPng")]
    pub extern "system" fn begin(_: *mut (), _: *mut (), generation: i64) -> u8 {
        ps_begin_png(generation as u64).into()
    }

    #[cfg(target_os = "android")]
    #[unsafe(export_name = "Java_com_powlshaw_app_SystemChromePlugin_endPng")]
    pub extern "system" fn end(_: *mut (), _: *mut ()) {
        ps_end_png();
    }
}

pub(crate) fn clear_payload(book: Option<&str>, scope: Option<&str>, generation: u64) -> V {
    json!({"bookKey":book,"scopeKey":scope,"generation":generation})
}

pub(crate) fn deliver_png(app: &AppHandle, method: &str, payload: V) -> Result<V> {
    #[cfg(mobile)]
    return call(app, method, payload);
    #[cfg(desktop)]
    {
        let _ = (app, payload);
        Ok(match method {
            "sharePng" => json!({"shared":false}),
            "copyPng" => json!({"copied":false}),
            _ => json!({"cleared":true}),
        })
    }
}

// Invalidate immediately, even if the WebView is suspended. Never wait for
// the platform queue on the copyright or logout path.
pub(crate) fn revoke_png(app: &AppHandle, book: Option<&str>, scope: Option<&str>) {
    let generation = app.state::<crate::State>().invalidate_shares();
    #[cfg(mobile)]
    {
        let payload = clear_payload(book, scope, generation);
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = deliver_png(&app, "clearShareCache", payload);
        });
    }
    #[cfg(desktop)]
    let _ = (generation, book, scope);
}

pub fn save_png_scoped(
    app: &AppHandle,
    filename: &str,
    base64_png: &str,
    recheck: impl FnOnce() -> Result<()>,
) -> Result<V> {
    let (name, bytes) = crate::media::png(filename, base64_png)?;
    #[cfg(target_os = "android")]
    {
        drop(bytes);
        recheck()?;
        call(
            app,
            "savePng",
            json!({"filename":name,"base64Png":base64_png}),
        )
    }
    #[cfg(not(target_os = "android"))]
    {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("PNG", &["png"])
            .set_file_name(name)
            .blocking_save_file()
        else {
            return Ok(json!({"saved":false}));
        };
        recheck()?;
        #[cfg(desktop)]
        let (mut out, path) = {
            let mut path = file.into_path()?;
            let out = if path.extension().is_none() {
                path.set_extension("png");
                File::create_new(&path)?
            } else {
                ensure!(
                    path.extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
                );
                File::create(&path)?
            };
            (out, path.to_string_lossy().into_owned())
        };
        #[cfg(target_os = "ios")]
        let mut access = ScopedAccess::new(app);
        #[cfg(target_os = "ios")]
        let (mut out, path) = {
            let path = file.to_string();
            let mut opts = tauri_plugin_fs::OpenOptions::new();
            opts.write(true).create(true).truncate(true);
            (access.open(file, opts)?, path)
        };
        out.write_all(&bytes)?;
        out.sync_all()?;
        Ok(json!({"saved":true,"path":path}))
    }
}

pub fn open_directory(path: &Path) -> Result<()> {
    #[cfg(desktop)]
    {
        ensure!(path.is_dir() && !path.is_symlink(), "invalid_location");
        #[cfg(target_os = "windows")]
        let status = std::process::Command::new("explorer.exe")
            .arg(path)
            .spawn()
            .map(|_| true)?;
        #[cfg(target_os = "macos")]
        let status = std::process::Command::new("/usr/bin/open")
            .arg(path)
            .status()
            .map(|s| s.success())?;
        #[cfg(target_os = "linux")]
        let status = std::process::Command::new("xdg-open")
            .arg(path)
            .status()
            .map(|s| s.success())?;
        ensure!(status, "open_directory_failed");
        Ok(())
    }
    #[cfg(mobile)]
    {
        let _ = path;
        Ok(())
    }
}

pub fn pick_directory(app: &AppHandle, kind: &str) -> Result<Option<(String, String)>> {
    #[cfg(desktop)]
    {
        let _ = kind;
        let Some(picked) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let path = picked.into_path()?;
        let display = path
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| path.to_str().unwrap_or("目录"))
            .to_owned();
        Ok(Some((path.to_string_lossy().into_owned(), display)))
    }
    #[cfg(target_os = "android")]
    {
        ensure!(kind == "books_dir", "storage_location_unsupported");
        let res = call(app, "pickStorageTree", json!({}))?;
        if res["cancelled"] == true {
            return Ok(None);
        }
        let uri = res["uri"].as_str().context("invalid_location")?.to_owned();
        let display = res["displayName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("外部书库目录")
            .to_owned();
        Ok(Some((uri, display)))
    }
    #[cfg(target_os = "ios")]
    {
        let _ = (app, kind);
        Ok(None)
    }
}

pub fn check_storage_grant(app: &AppHandle, uri: &str) -> bool {
    #[cfg(target_os = "android")]
    {
        call(app, "checkStorageGrant", json!({"uri": uri}))
            .ok()
            .and_then(|v| v["granted"].as_bool())
            .unwrap_or(false)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        let path = Path::new(uri);
        path.is_dir() && !path.is_symlink()
    }
}

fn safe_export_filename(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        return "book.epub".into();
    }
    let (stem, ext) = match trimmed.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() && e.len() <= 16 && e.is_ascii() => {
            (s, Some(e))
        }
        _ => (trimmed, None),
    };
    let mut out = String::new();
    for ch in stem.chars() {
        if out.len() + ch.len_utf8() > 110 {
            break;
        }
        out.push(ch);
    }
    let out = out.trim_end_matches(['.', ' ']);
    let base = if out.is_empty() { "book" } else { out };
    match ext {
        Some(ext) => format!("{base}.{ext}"),
        None => base.to_owned(),
    }
}

#[cfg(mobile)]
fn share_tag(raw: Option<&str>) -> String {
    use base64::Engine as _;
    use sha2::{Digest, Sha256};
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => {
            let hash = Sha256::digest(value.as_bytes());
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(hash)
        }
        None => "~".into(),
    }
}

#[cfg(mobile)]
fn stage_in_mobile_share_cache(
    app: &AppHandle,
    source: &Path,
    filename: &str,
    book_key: Option<&str>,
    scope_key: Option<&str>,
) -> Result<PathBuf> {
    let cache = app.path().cache_dir()?;
    let share_dir = cache.join("share");
    std::fs::create_dir_all(&share_dir)?;
    let safe_name = safe_export_filename(filename);
    let ext = Path::new(&safe_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin");
    let unique = format!(
        "psbook-{}.{}.{}.{}",
        share_tag(book_key),
        share_tag(scope_key),
        uuid::Uuid::new_v4().simple(),
        ext
    );
    let dest = share_dir.join(unique);
    std::fs::copy(source, &dest)?;
    Ok(dest)
}

#[allow(clippy::too_many_arguments)]
pub fn deliver_book_export(
    app: &AppHandle,
    source: &Path,
    filename: &str,
    mime: &str,
    destination: &str,
    book_key: Option<&str>,
    scope_key: Option<&str>,
    recheck: impl FnOnce() -> Result<()>,
) -> Result<V> {
    let safe_name = safe_export_filename(filename);
    #[cfg(target_os = "android")]
    {
        recheck()?;
        let staged = stage_in_mobile_share_cache(app, source, &safe_name, book_key, scope_key)?;
        let staged_str = staged.to_string_lossy().into_owned();
        if destination == "share" {
            let res = call(
                app,
                "shareFile",
                json!({"path": staged_str, "filename": safe_name, "mimeType": mime}),
            );
            let Ok(res) = res else {
                let _ = std::fs::remove_file(&staged);
                return Err(res.unwrap_err());
            };
            let shared = res["shared"] == true || res["opened"] == true;
            if !shared {
                let _ = std::fs::remove_file(&staged);
            }
            return Ok(json!({
                "exported": shared,
                "cancelled": !shared,
                "filename": safe_name
            }));
        }
        let res = call(
            app,
            "saveExportFile",
            json!({"path": staged_str, "filename": safe_name, "mimeType": mime}),
        );
        let _ = std::fs::remove_file(&staged);
        let res = res?;
        return Ok(json!({
            "exported": res["exported"] == true,
            "cancelled": res["cancelled"] == true,
            "filename": res["filename"].as_str().unwrap_or(&safe_name)
        }));
    }
    #[cfg(target_os = "ios")]
    {
        let _ = mime;
        recheck()?;
        let staged = stage_in_mobile_share_cache(app, source, &safe_name, book_key, scope_key)?;
        let staged_str = staged.to_string_lossy().into_owned();
        let method = if destination == "share" {
            "shareFile"
        } else {
            "exportDocument"
        };
        let res = call(
            app,
            method,
            json!({"path": staged_str, "filename": safe_name}),
        );
        let _ = std::fs::remove_file(&staged);
        let res = res?;
        return Ok(json!({
            "exported": res["exported"] == true,
            "cancelled": res["cancelled"] == true,
            "filename": res["filename"].as_str().unwrap_or(&safe_name)
        }));
    }
    #[cfg(desktop)]
    {
        let _ = (mime, destination, book_key, scope_key);
        let ext = Path::new(&safe_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("epub");
        let Some(target) = app
            .dialog()
            .file()
            .add_filter(ext.to_ascii_uppercase(), &[ext])
            .set_file_name(&safe_name)
            .blocking_save_file()
        else {
            return Ok(json!({"exported": false, "cancelled": true}));
        };
        recheck()?;
        let mut dest = target.into_path()?;
        if dest.extension().is_none() {
            dest.set_extension(ext);
        }
        std::fs::copy(source, &dest)?;
        let path_str = dest.to_string_lossy().into_owned();
        let out_name = dest
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&safe_name)
            .to_owned();
        Ok(json!({
            "exported": true,
            "cancelled": false,
            "filename": out_name,
            "path": path_str
        }))
    }
}

pub fn save_image_bytes(
    app: &AppHandle,
    filename: &str,
    bytes: &[u8],
    mime: &str,
    book_key: Option<&str>,
    scope_key: Option<&str>,
    recheck: impl FnOnce() -> Result<()>,
) -> Result<V> {
    let safe_name = safe_export_filename(filename);
    #[cfg(mobile)]
    {
        recheck()?;
        let cache = app.path().cache_dir()?;
        let share_dir = cache.join("share");
        std::fs::create_dir_all(&share_dir)?;
        let ext = Path::new(&safe_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png");
        let staged = share_dir.join(format!(
            "psbook-{}.{}.{}.{}",
            share_tag(book_key),
            share_tag(scope_key),
            uuid::Uuid::new_v4().simple(),
            ext
        ));
        std::fs::write(&staged, bytes)?;
        let staged_str = staged.to_string_lossy().into_owned();
        #[cfg(target_os = "android")]
        let res = call(
            app,
            "saveExportFile",
            json!({"path": staged_str, "filename": safe_name, "mimeType": mime}),
        );
        #[cfg(target_os = "ios")]
        let res = {
            let _ = mime;
            call(
                app,
                "exportDocument",
                json!({"path": staged_str, "filename": safe_name}),
            )
        };
        let _ = std::fs::remove_file(&staged);
        let res = res?;
        return Ok(json!({
            "saved": res["exported"] == true,
            "filename": res["filename"].as_str().unwrap_or(&safe_name)
        }));
    }
    #[cfg(desktop)]
    {
        let _ = (mime, book_key, scope_key);
        let ext = Path::new(&safe_name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png");
        let Some(file) = app
            .dialog()
            .file()
            .add_filter(ext.to_ascii_uppercase(), &[ext])
            .set_file_name(&safe_name)
            .blocking_save_file()
        else {
            return Ok(json!({"saved": false}));
        };
        recheck()?;
        let mut path = file.into_path()?;
        if path.extension().is_none() {
            path.set_extension(ext);
        }
        let mut out = File::create(&path)?;
        out.write_all(bytes)?;
        out.sync_all()?;
        Ok(json!({
            "saved": true,
            "filename": path.file_name().and_then(|n| n.to_str()).unwrap_or(&safe_name),
            "path": path.to_string_lossy().into_owned()
        }))
    }
}

#[cfg(mobile)]
const MAX_DICT_STAGE_BYTES: u64 = 2 << 30;

#[cfg(mobile)]
fn copy_bounded(src: &mut impl std::io::Read, dest: &Path, remaining: &mut u64) -> Result<()> {
    use std::io::Read;
    let mut out = File::create_new(dest)?;
    let written = std::io::copy(&mut src.take(remaining.saturating_add(1)), &mut out)?;
    if written > *remaining {
        drop(out);
        let _ = std::fs::remove_file(dest);
        anyhow::bail!("dictionary_too_large");
    }
    *remaining -= written;
    out.sync_all()?;
    Ok(())
}

pub fn pick_dictionary_sources(
    app: &AppHandle,
    folder: bool,
    stage_dir: &Path,
) -> Result<Option<(Vec<PathBuf>, String)>> {
    #[cfg(desktop)]
    {
        let _ = stage_dir;
        if folder {
            let Some(picked) = app.dialog().file().blocking_pick_folder() else {
                return Ok(None);
            };
            let path = picked.into_path()?;
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("离线词典")
                .to_owned();
            return Ok(Some((vec![path], name)));
        }
        let Some(picked) = app
            .dialog()
            .file()
            .add_filter(
                "词典文件",
                &[
                    "ifo", "idx", "gz", "syn", "dict", "dz", "mdx", "mdd", "zip", "tsv", "json",
                    "jsonl", "txt",
                ],
            )
            .blocking_pick_files()
        else {
            return Ok(None);
        };
        if picked.is_empty() {
            return Ok(None);
        }
        let mut paths = Vec::with_capacity(picked.len());
        for item in picked {
            paths.push(item.into_path()?);
        }
        let name = paths
            .iter()
            .find(|p| {
                matches!(
                    p.extension()
                        .and_then(|e| e.to_str())
                        .map(str::to_ascii_lowercase)
                        .as_deref(),
                    Some("ifo" | "mdx" | "zip" | "tsv" | "json" | "jsonl" | "txt")
                )
            })
            .or_else(|| paths.first())
            .and_then(|p| p.file_stem())
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("离线词典")
            .to_owned();
        Ok(Some((paths, name)))
    }
    #[cfg(target_os = "android")]
    {
        let res = call(
            app,
            "pick",
            json!({"folder": folder, "multiple": !folder, "persist": false, "allFiles": true}),
        )?;
        let Some(files) = res["files"].as_array() else {
            return Ok(None);
        };
        if files.is_empty() {
            return Ok(None);
        }
        let mut remaining = MAX_DICT_STAGE_BYTES;
        let mut staged = Vec::new();
        ensure!(
            files.len() <= 512 && res["truncated"] != true,
            "too_many_files"
        );
        let mut groups = std::collections::HashMap::new();
        for item in files {
            let Some(uri) = item["uri"].as_str() else {
                continue;
            };
            let raw_name = item["name"].as_str().unwrap_or("dict.bin");
            let safe_name = safe_export_filename(raw_name);
            let mut src = descriptor(app, uri, "r")?;
            let index = groups.len();
            let group = groups
                .entry(item["dictionaryFolder"].as_str().unwrap_or_default())
                .or_insert(index);
            let parent = stage_dir.join(group.to_string());
            std::fs::create_dir_all(&parent)?;
            let dest = parent.join(&safe_name);
            if dest.exists() {
                continue;
            }
            copy_bounded(&mut src, &dest, &mut remaining)?;
            staged.push(dest);
        }
        if staged.is_empty() {
            return Ok(None);
        }
        let name = res["rootName"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| {
                staged
                    .iter()
                    .find(|p| {
                        matches!(
                            p.extension()
                                .and_then(|e| e.to_str())
                                .map(str::to_ascii_lowercase)
                                .as_deref(),
                            Some("ifo" | "mdx" | "zip" | "tsv" | "json" | "jsonl" | "txt")
                        )
                    })
                    .or_else(|| staged.first())
                    .and_then(|p| p.file_stem())
                    .and_then(|s| s.to_str())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| "离线词典".into());
        Ok(Some((staged, name)))
    }
    #[cfg(target_os = "ios")]
    {
        // tauri-plugin-dialog only provides blocking_pick_folder on desktop.
        ensure!(!folder, "import_directory_unsupported");
        let Some(picked) = app.dialog().file().blocking_pick_files() else {
            return Ok(None);
        };
        if picked.is_empty() {
            return Ok(None);
        }
        let mut remaining = MAX_DICT_STAGE_BYTES;
        let mut staged = Vec::new();
        ensure!(picked.len() <= 512, "too_many_files");
        for item in picked {
            let raw_name = item
                .to_string()
                .rsplit('/')
                .next()
                .unwrap_or("dict.bin")
                .to_owned();
            let decoded = percent_encoding::percent_decode_str(&raw_name)
                .decode_utf8_lossy()
                .into_owned();
            let dest = stage_dir.join(safe_export_filename(&decoded));
            let mut access = ScopedAccess::new(app);
            let mut opts = tauri_plugin_fs::OpenOptions::new();
            opts.read(true);
            {
                let mut src = access.open(item, opts)?;
                copy_bounded(&mut src, &dest, &mut remaining)?;
            }
            drop(access);
            staged.push(dest);
        }
        if staged.is_empty() {
            return Ok(None);
        }
        let name = staged
            .iter()
            .find(|p| {
                matches!(
                    p.extension()
                        .and_then(|e| e.to_str())
                        .map(str::to_ascii_lowercase)
                        .as_deref(),
                    Some("ifo" | "mdx" | "zip" | "tsv" | "json" | "jsonl" | "txt")
                )
            })
            .or_else(|| staged.first())
            .and_then(|p| p.file_stem())
            .and_then(|s| s.to_str())
            .unwrap_or("离线词典")
            .to_owned();
        Ok(Some((staged, name)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn batch_keeps_each_failure_and_reports_duplicate_selections() -> Result<()> {
        let mut batch = Picked::default();
        batch.record("one.txt", Ok("first".into()), false)?;
        batch.record(
            "denied.txt",
            Err(anyhow::anyhow!("import_permission_denied")),
            false,
        )?;
        batch.record("copy.txt", Ok("first".into()), false)?;
        batch.record("two.txt", Ok("second".into()), false)?;
        assert_eq!(batch.ids, ["first", "second"]);
        assert_eq!(
            batch.failures,
            [
                json!({"name":"denied.txt","reason":"import_permission_denied"}),
                json!({"name":"copy.txt","reason":"import_duplicate"}),
            ]
        );
        Ok(())
    }

    #[test]
    fn import_errors_survive_picker_wrapping() {
        for (message, expected) in [
            ("import_drm_protected", "import_drm_protected"),
            ("no chapters", "import_empty_file"),
            ("no readable pages", "import_empty_file"),
            ("unknown type", "import_unsupported_format"),
        ] {
            let error = anyhow::anyhow!(message).context("picker");
            assert_eq!(import_error_code(&error), expected);
            assert_eq!(import_error_code(&anyhow::anyhow!(expected)), expected);
        }
    }

    #[cfg(desktop)]
    #[test]
    fn notes_text_replaces_the_target_only_when_complete() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let destination = dir.path().join("notes.md");
        std::fs::write(&destination, "旧笔记")?;
        drop(BackupFile::beside(destination.clone())?);
        assert_eq!(std::fs::read_to_string(&destination)?, "旧笔记");
        BackupFile::beside(destination.clone())?.publish_text("# 破晓读书笔记\n")?;
        assert_eq!(std::fs::read_to_string(&destination)?, "# 破晓读书笔记\n");
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }

    #[test]
    fn backup_only_replaces_the_destination_after_successful_export() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let destination = dir.path().join("old.psv3");
        fs::write(&destination, b"previous backup")?;
        let db = rusqlite::Connection::open_in_memory()?;
        let journal = ps_sync_byos::Journal::open(&db)?;
        let source = dir.path().join("missing.txt");
        {
            let mut out = BackupFile::beside(destination.clone())?;
            assert!(journal.export(&mut out, &[&source]).is_err());
        }
        assert_eq!(fs::read(&destination)?, b"previous backup");
        {
            let mut out = BackupFile::beside(destination.clone())?;
            journal.export(&mut out, &[])?;
            out.file.set_len(15)?;
            assert!(out.flush().is_err());
        }
        assert_eq!(fs::read(&destination)?, b"previous backup");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        fs::write(&source, b"book")?;
        let mut out = BackupFile::beside(destination.clone())?;
        journal.export(&mut out, &[&source])?;
        Write::flush(&mut &mut out)?;
        assert_eq!(fs::read(&destination)?, b"previous backup");
        out.flush()?;
        let mut expected = Vec::new();
        journal.export(&mut expected, &[&source])?;
        assert_eq!(fs::read(&destination)?, expected);
        assert_eq!(out.metadata()?.len(), expected.len() as u64);
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn ios_picker_copies_new_and_previously_linked_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(dir.path(), "device")?;
        for (name, legacy) in [("new #1.txt", false), ("old %20.txt", true)] {
            let path = dir.path().join(name);
            fs::write(&path, name)?;
            if legacy {
                ps_importer::import(&mut p, &path, ps_importer::Mode::Link)?;
            }
            let url = tauri::Url::from_file_path(&path).unwrap();
            let picked = tauri_plugin_dialog::FilePath::Url(url).into_path()?;
            assert_eq!(picked, path);
            let id = import_ios_copy(&mut p, &picked, None)?;
            fs::remove_file(path)?;
            let uri: String = p.db.query_row(
                "SELECT uri FROM file_bindings JOIN local_books ON book_id=id
                 WHERE id=? AND storage_mode='copy' AND permission_ref IS NULL",
                [id],
                |row| row.get(0),
            )?;
            assert!(uri.starts_with("originals/"));
            assert_eq!(fs::read_to_string(p.dir.join(uri))?, name);
        }
        Ok(())
    }

    #[test]
    fn reselect_missing_managed_epub_checks_identity_and_never_overwrites() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(root.path(), "device")?;
        let path = root.path().join("test.epub");
        let mut z = zip::ZipWriter::new(File::create(&path)?);
        for (key, data) in [
            ("mimetype", "application/epub+zip"),
            (
                "book.opf",
                r#"<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>"#,
            ),
            ("a.xhtml", "<html><body><p>original</p></body></html>"),
        ] {
            z.start_file(key, zip::write::SimpleFileOptions::default())?;
            z.write_all(data.as_bytes())?;
        }
        z.finish()?;
        let id = ps_importer::import(&mut p, &path, ps_importer::Mode::Copy)?;
        let orig = p.dir.join(format!("originals/{id}.EPUB"));
        let detached = root.path().join("detached");
        fs::rename(&orig, &detached)?;
        let different = root.path().join("other.epub");
        fs::write(&different, b"other")?;
        assert!(import_one(&mut p, &different, true, Some(&id), None).is_err());
        assert!(!orig.exists());
        assert_eq!(import_one(&mut p, &path, true, Some(&id), None)?, id);
        assert_eq!(fs::read(&orig)?, fs::read(&detached)?);
        fs::write(&orig, b"never replace")?;
        let _ = import_one(&mut p, &path, true, Some(&id), None);
        assert_eq!(fs::read(&orig)?, b"never replace");
        Ok(())
    }

    #[test]
    fn relink_keeps_a_durable_copy_only_after_identity_and_storage_checks() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(root.path(), "device")?;
        let source = root.path().join("original.txt");
        fs::write(&source, b"original text")?;
        let id = ps_importer::import(&mut p, &source, ps_importer::Mode::Link)?;
        let stage = tempfile::tempdir_in(&p.dir)?;
        let path = stage.path().join("book.bin");
        let uri = "content://books/42";
        let binding = |p: &ps_db::Partition| -> Result<(String, String)> {
            Ok(p.db.query_row(
                "SELECT b.storage_mode,f.uri FROM local_books b JOIN file_bindings f
                 ON b.id=f.book_id WHERE b.id=?",
                [&id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?)
        };
        fs::copy(&source, &path)?;
        import_one(&mut p, &path, true, Some(&id), Some(uri))?;
        assert_eq!(binding(&p)?, ("link".into(), uri.into()));
        fs::write(&path, b"different text")?;
        assert!(import_one(&mut p, &path, false, Some(&id), Some(uri)).is_err());
        assert_eq!(binding(&p)?, ("link".into(), uri.into()));
        fs::copy(&source, &path)?;
        let original = p.dir.join(format!("originals/{id}.TXT"));
        fs::write(&original, b"existing file")?;
        assert!(import_one(&mut p, &path, false, Some(&id), Some(uri)).is_err());
        assert_eq!(fs::read(&original)?, b"existing file");
        assert_eq!(binding(&p)?, ("link".into(), uri.into()));
        fs::remove_file(&original)?;
        assert_eq!(import_one(&mut p, &path, false, Some(&id), Some(uri))?, id);
        stage.close()?;
        let (mode, relative) = binding(&p)?;
        assert_eq!(mode, "copy");
        assert_eq!(p.dir.join(&relative), original);
        assert_eq!(fs::read(&original)?, b"original text");
        let asset: String = p.db.query_row(
            "SELECT relative_path FROM assets WHERE book_id=? AND kind='source_book'",
            [&id],
            |row| row.get(0),
        )?;
        assert_eq!(asset, relative);
        Ok(())
    }

    #[test]
    fn external_url_validation_accepts_long_google_oauth_url_and_blocks_unsafe_input() {
        let oauth = concat!(
            "https://accounts.google.com/o/oauth2/v2/auth?",
            "client_id=123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com",
            "&redirect_uri=https%3A%2F%2Fpowlshaw.com%2Fapi%2Fmobile%2Fbyos%2Fgdrive%2Fcallback",
            "&response_type=code",
            "&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file",
            "&access_type=offline&prompt=consent",
            "&code_challenge=0123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
            "&code_challenge_method=S256",
            "&state=v1.0123456789abcdef0123456789abcdef.aHR0cDovLzEyNy4wLjAuMTo1NDMyMS9vYXV0aC9nZHJpdmU"
        );
        assert!(oauth.len() > 450);
        assert!(valid_external_url(oauth));
        assert!(valid_external_url("https://powlshaw.com/changelog"));
        assert!(valid_external_url(
            "https://github.com/Tzimtzum414/PowlShaw/releases"
        ));
        assert!(!valid_external_url(
            "http://accounts.google.com/o/oauth2/v2/auth"
        ));
        assert!(!valid_external_url("https://evil.example/o/oauth2/v2/auth"));
        assert!(!valid_external_url(&format!("{oauth} extra")));
        assert!(!valid_external_url(&format!("{oauth}\0")));
        assert!(!valid_external_url(&format!("{oauth}\"")));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_external_url_uses_shellexecute_for_long_oauth_urls_and_reports_failures()
    -> Result<()> {
        use windows_sys::Win32::UI::Shell::{
            SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        unsafe fn wide_to_string(ptr: *const u16) -> Result<String> {
            assert!(!ptr.is_null());
            let mut len = 0;
            while unsafe { *ptr.add(len) } != 0 {
                len += 1;
            }
            Ok(String::from_utf16(unsafe {
                std::slice::from_raw_parts(ptr, len)
            })?)
        }

        let oauth = concat!(
            "https://accounts.google.com/o/oauth2/v2/auth?",
            "client_id=123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com",
            "&redirect_uri=https%3A%2F%2Fpowlshaw.com%2Fapi%2Fmobile%2Fbyos%2Fgdrive%2Fcallback",
            "&response_type=code",
            "&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fdrive.file",
            "&access_type=offline&prompt=consent",
            "&code_challenge=0123456789abcdefghijklmnopqrstuvwxyzABCDEFG",
            "&code_challenge_method=S256",
            "&state=v1.0123456789abcdef0123456789abcdef.aHR0cDovLzEyNy4wLjAuMTo1NDMyMS9vYXV0aC9nZHJpdmU"
        );
        assert!(oauth.len() > 450);
        assert!(encode_wide_z("bad\0url").is_err());

        let mut seen = false;
        open_external_url_windows_with(oauth, |info| {
            seen = true;
            assert_eq!(info.cbSize, std::mem::size_of::<SHELLEXECUTEINFOW>() as u32);
            assert_eq!(info.fMask, SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI);
            assert_eq!(info.nShow, SW_SHOWNORMAL);
            assert!(info.lpParameters.is_null());
            assert!(info.lpDirectory.is_null());
            assert_eq!(unsafe { wide_to_string(info.lpVerb)? }, "open");
            assert_eq!(unsafe { wide_to_string(info.lpFile)? }, oauth);
            Ok(())
        })?;
        assert!(seen);

        let err =
            open_external_url_windows_with(oauth, |_| anyhow::bail!("shell_execute_failed:1155"))
                .unwrap_err();
        assert_eq!(err.to_string(), "shell_execute_failed:1155");
        Ok(())
    }
}
