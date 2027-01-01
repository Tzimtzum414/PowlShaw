mod commands;
pub(crate) mod dictionary;
pub(crate) mod export;
pub(crate) mod jobs;
mod library_ops;
mod media;
mod native;
mod privacy;
mod reader;
mod reading_sync;
mod remote;
mod runtime;
pub(crate) mod storage_loc;
mod sync;
mod system_fonts;
pub(crate) mod translation;
mod updater;
mod v38_commands;
use ps_reader_host::ReaderHost;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tauri::{
    Manager,
    ipc::{InvokeBody, Request},
};

fn safe_api_code(raw: &str) -> Option<String> {
    let mut parts = raw.split(':');
    let code = parts.next()?;
    if code.is_empty()
        || code.len() > 64
        || !code
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return None;
    }
    match (code, parts.next(), parts.next()) {
        ("rate_limited", Some(seconds), None)
            if !seconds.is_empty()
                && seconds.len() <= 10
                && seconds.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            Some(format!("{code}:{seconds}"))
        }
        (_, _, _) => Some(code.to_owned()),
    }
}

fn request_error_code(name: &str, error: &anyhow::Error) -> String {
    if error.is::<privacy::Locked>() {
        return "app_locked".into();
    }
    if error.chain().any(|e| e.is::<ps_sync_byos::SyncCancelled>()) {
        return "byos_sync_cancelled".into();
    }
    if let Some(api) = error.downcast_ref::<remote::ApiError>() {
        let code = safe_api_code(&api.0).unwrap_or_else(|| format!("{name}_failed"));
        if name.starts_with("byos_onedrive_")
            && let Some(suffix) = code.strip_prefix("gdrive_")
        {
            return format!("onedrive_{suffix}");
        }
        return code;
    }
    if matches!(
        name,
        "library_import_bytes"
            | "library_import_picker"
            | "library_import_folder"
            | "library_scan_folder_preview"
            | "library_commit_folder_scan"
            | "library_import_paths"
            | "library_add_watch_root"
            | "library_relink_file"
    ) {
        return library_ops::classify_import_error(error).into();
    }
    if let Some(probe) = error.downcast_ref::<ps_sync_byos::ConnectionTestError>() {
        return probe.error_code.into();
    }
    if let Some(error) = error.downcast_ref::<reqwest::Error>() {
        if let Some(status) = error.status() {
            return format!("http_{}", status.as_u16());
        }
        if error.is_timeout() {
            return "timeout".into();
        }
        let msg = format!("{error:#}").to_ascii_lowercase();
        if msg.contains("proxy") || msg.contains("socks") || msg.contains("407") {
            return "proxy_error".into();
        }
        return "network_error".into();
    }
    if matches!(
        name,
        "translation_list_models" | "translation_delete_profile" | "dictionary_import"
    ) && let Some(code) = safe_api_code(&error.to_string())
    {
        return code;
    }
    if let Some(code) = ps_api_client::network_error_code(error) {
        return code.into();
    }
    if error.chain().any(|cause| {
        matches!(
            cause.to_string().as_str(),
            "vault_error" | "Vault unavailable. Please retry."
        ) || cause.to_string().contains("keyring")
            || cause.to_string().contains("credential")
    }) {
        return "vault_error".into();
    }
    if (name.starts_with("storage_")
        || name.starts_with("translation_")
        || name.starts_with("dictionary_")
        || matches!(
            name,
            "library_export_book"
                | "reader_get_images"
                | "reader_save_image"
                | "reader_upgrade_epub"
                | "job_get_status"
                | "job_cancel"
        ))
        && let Some(code) = safe_api_code(&error.to_string())
    {
        return code;
    }
    format!("{name}_failed")
}

#[cfg(debug_assertions)]
fn request_error_status(error: &anyhow::Error) -> Option<u16> {
    error
        .downcast_ref::<reqwest::Error>()
        .and_then(|error| error.status())
        .map(|status| status.as_u16())
}

#[derive(Default)]
struct State {
    client: Mutex<Option<commands::Client>>,
    #[cfg(not(mobile))]
    share_fence: native::ShareFence,
    backups: Mutex<sync::BackupSession>,
    privacy: Mutex<privacy::Access>,
    privacy_init: Mutex<()>,
    startup: Mutex<()>,
    fonts: Arc<media::DeviceFonts>,
    refreshing: std::sync::atomic::AtomicBool,
    imports: Mutex<()>,
    sync: Mutex<()>,
    drive_auth: sync::DriveAuth,
    personal_only: Mutex<bool>,
    last_foreground: Mutex<Option<std::time::Instant>>,
    host: Arc<ReaderHost>,
}

async fn dispatch(
    name: &'static str,
    webview: tauri::Webview,
    request: Request<'_>,
) -> Result<Value, String> {
    let InvokeBody::Json(args) = request.body() else {
        return Err("invalid_input".into());
    };
    let fields = fields(name).ok_or("invalid_command")?;
    if !args
        .as_object()
        .is_some_and(|obj| obj.keys().all(|key| fields.contains(&key.as_str())))
    {
        return Err("invalid_input".into());
    }
    let limit = match name {
        "media_save_png" | "media_share_png" | "media_copy_png" => 23 << 20,
        "fonts_import_custom" => 44 << 20,
        _ => 8 << 20,
    };
    if webview.label() != "main" || !runtime::fits_request(args, limit) {
        return Err("invalid_input".into());
    }
    let app = webview.app_handle().clone();
    if name == "applock_set_state" {
        let event = args["state"].as_str().ok_or("invalid_input")?;
        let receipt = app
            .state::<State>()
            .receive_applock_state(event, std::time::Instant::now())?;
        return match receipt {
            privacy::Receipt::Ready(locked) => Ok(Value::Bool(locked)),
            privacy::Receipt::Cold(reply) => tauri::async_runtime::spawn_blocking(move || {
                app.state::<State>()
                    .init_privacy(&app)
                    .map_err(|e| request_error_code(name, &e))?;
                reply
                    .try_recv()
                    .map(Value::Bool)
                    .map_err(|_| "app_locked".to_owned())
            })
            .await
            .map_err(|_| "task_failed")?,
        };
    }
    if name == "byos_cancel_sync" {
        match args.get("jobId") {
            None | Some(Value::Null) => {}
            Some(Value::String(id)) if uuid::Uuid::parse_str(id).is_ok() => {}
            _ => return Err("invalid_input".into()),
        }
    }
    let args = args.clone();
    let job = sync::management::ActiveSyncGuard::enqueue(name, &args, &app);
    tauri::async_runtime::spawn_blocking(move || {
        if name == "chrome_status" {
            return native::chrome_status(&app);
        }
        if name == "chrome_apply" {
            return native::chrome(&app, &args["state"]);
        }
        if name == "back_intercept_set" {
            return native::back_intercept(&app, args["enabled"].as_bool().unwrap_or(false));
        }
        // These snapshots and cancellation flags must remain accessible while
        // an import dialog, transfer, or foreground command owns its lane.
        if name == "library_cancel_import" {
            return library_ops::cancel_active(&app);
        }
        if name == "library_get_op_state" {
            return library_ops::current_op_state();
        }
        if name == "byos_get_sync_state" {
            return sync::management::current_sync_state();
        }
        if name == "byos_cancel_sync" {
            return sync::management::cancel_job(args["jobId"].as_str());
        }
        if name == "app_cancel_update_download" {
            return updater::cancel_active();
        }
        if name == "job_get_status" {
            let job_id = args["jobId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("invalid_input"))?;
            return jobs::JOBS.status_snapshot(&app, job_id);
        }
        if name == "job_cancel" {
            let job_id = args["jobId"]
                .as_str()
                .ok_or_else(|| anyhow::anyhow!("invalid_input"))?;
            return Ok(Value::Bool(jobs::JOBS.job_cancel(job_id)));
        }
        if matches!(name, "volume_turn_set" | "selection_menu_set") {
            let enabled = args["enabled"]
                .as_bool()
                .ok_or_else(|| anyhow::anyhow!("enabled"))?;
            return if name == "selection_menu_set" {
                native::selection_menu(&app, enabled)
            } else {
                native::volume_turn(&app, enabled)
            };
        }
        let run = || app.state::<State>().execute(name, &args, &app);
        match job {
            Some(job) => {
                let state = app.state::<State>();
                state.init_privacy(&app)?;
                state
                    .privacy
                    .lock()
                    .map_err(|_| anyhow::anyhow!("app_locked"))?
                    .begin(name)?;
                job.run_queued(&state, name, &args, run)
            }
            None => run(),
        }
    })
    .await
    .map_err(|_| "task_failed")?
    .map_err(|e| {
        let code = request_error_code(name, &e);
        #[cfg(debug_assertions)]
        eprintln!(
            "[powlshaw:{name}] code={code} status={}",
            request_error_status(&e)
                .map(|status| status.to_string())
                .unwrap_or_else(|| "none".into())
        );
        code
    })
}
macro_rules! commands {
    ($($name:ident($($arg:literal),*)),+ $(,)?) => {
        fn fields(name:&str)->Option<&'static [&'static str]>{
            match name { $(stringify!($name)=>Some(&[$($arg),*]),)+ _=>None }
        }
        $(#[tauri::command]
        async fn $name(webview:tauri::Webview,request:Request<'_>)->Result<Value,String>{
            dispatch(stringify!($name),webview,request).await
        })+
        fn register(builder:tauri::Builder<tauri::Wry>)->tauri::Builder<tauri::Wry>{
            builder.invoke_handler(tauri::generate_handler![$($name),+])
        }
    }
}
include!("ipc.rs");

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().manage(State::default());
    #[cfg(target_os = "ios")]
    let builder = builder.plugin(tauri_plugin_fs::init());
    #[cfg(not(target_os = "android"))]
    let builder = builder.plugin(tauri_plugin_dialog::init());
    #[cfg(mobile)]
    let builder = builder.plugin(native::plugin());
    #[cfg(desktop)]
    let builder = builder.manage(native::DesktopChrome::default()).plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("desktop-chrome")
            .js_init_script(format!(
                "{}Object.defineProperty(window,'__PS_DESKTOP_OS__',{{value:'{}'}});\n{}",
                native::platform_script(),
                std::env::consts::OS,
                include_str!("window.js")
            ))
            .build(),
    );
    register(builder)
        .register_asynchronous_uri_scheme_protocol("psreader", |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let admitted = app
                .state::<State>()
                .privacy
                .lock()
                .ok()
                .and_then(|mut access| access.resource_epoch());

            tauri::async_runtime::spawn_blocking(move || {
                let state = app.state::<State>();
                let resource = || state.privacy.lock().ok()?.resource_epoch();
                let result = {
                    let mut response = tauri::http::Response::builder();
                    if request.method() == "GET"
                        && let Some(epoch) = admitted
                        && request.uri().path().starts_with("/v3/avatar/")
                        && let Ok((mime, bytes)) = remote::avatar(&state, request.uri())
                        && resource() == Some(epoch)
                    {
                        response
                            .header("Content-Type", mime)
                            .header("Cache-Control", "private, no-store")
                            .header("X-Content-Type-Options", "nosniff")
                            .body(bytes)
                            .unwrap()
                    } else if request.method() == "GET"
                        && let Some(epoch) = admitted
                        && let Ok(r) = state.host.handle(&request.uri().to_string())
                        && resource() == Some(epoch)
                    {
                        for (k, v) in r.headers {
                            response = response.header(k, v)
                        }
                        if r.body.mime.starts_with("font/")
                            || request.uri().path().contains("/glyph_mask_")
                        {
                            response = response.header("Access-Control-Allow-Origin", "*");
                        }
                        response
                            .header("Content-Type", r.body.mime)
                            .body(r.body.bytes)
                            .unwrap()
                    } else {
                        response
                            .status(404)
                            .header("Cache-Control", "no-store")
                            .body(Vec::new())
                            .unwrap()
                    }
                };
                responder.respond(result);
            });
        })
        .setup(|app| {
            reader::register_upgrade_emitter(app.handle());
            #[cfg(target_os = "windows")]
            if let Err(error) = native::install_selection_menu(app.handle()) {
                eprintln!("WebView2 selection menu: {error:#}");
            }
            runtime::foreground(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                runtime::foreground(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("startup failed")
}
#[cfg(all(test, desktop))]
mod tests;
