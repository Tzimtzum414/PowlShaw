//! v3.8.0 IPC glue: storage locations & compaction, book file export, reader images & EPUB upgrade,
//! immersive API translation, and offline dictionaries.
use crate::{
    State,
    commands::{self, Client, text},
    dictionary, export, jobs, native, reader, storage_loc, translation,
};
use anyhow::{Context, Result, ensure};
use ps_db::Partition;
use ps_keystore::KeyStore;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value as V, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

struct PickTicket {
    kind: String,
    locator: String,
    display_name: String,
    created: Instant,
}

static PICK_TICKETS: LazyLock<Mutex<HashMap<String, PickTicket>>> = LazyLock::new(Default::default);

fn prune_tickets(map: &mut HashMap<String, PickTicket>) {
    map.retain(|_, t| t.created.elapsed() < Duration::from_secs(1800));
    while map.len() > 32 {
        if let Some(oldest) = map
            .iter()
            .min_by_key(|(_, t)| t.created)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest);
        } else {
            break;
        }
    }
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                if !out.ends_with([' ', '\n']) {
                    out.push(' ');
                }
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn translation_error_message(code: &str) -> &'static str {
    match code {
        "authentication_failed" => "密钥无效或无访问权限，请核对接口密钥。",
        "model_not_found" => "模型名称不存在或当前账号无权访问。",
        "rate_limited" => "接口触发限流，请稍后再试。",
        "timeout" => "请求超时，请检查网络连接或代理设置。",
        "network_or_proxy_error" => "网络连接失败，请检查接口地址与代理设置。",
        "models_unavailable" => "接口未提供可用的模型列表，请手动填写模型名称。",
        "invalid_response" => "接口返回的内容无法识别，请检查协议和模型。",
        "invalid_endpoint" => "请检查接口地址。使用内网地址时，请先允许本地和内网访问。",
        "invalid_profile" => "接口参数不完整，请检查地址与模型名称。",
        "provider_error" => "翻译服务返回错误，请稍后重试。",
        "keystore_error" => "无法读取本机系统密钥链，请重试。",
        _ => "连接失败，请核对接口地址、模型和密钥。",
    }
}

fn default_preset_name(id: &str) -> &str {
    match id {
        "openai" => "OpenAI",
        "deepseek" => "DeepSeek",
        "gemini" => "Gemini",
        "siliconflow" => "硅基流动",
        "deepl" | "deepl-free" | "deepl-pro" => "DeepL",
        "custom" => "自定义接口",
        _ => id,
    }
}

pub(crate) fn slice_utf16(text: &str, start: usize, end: usize) -> Option<String> {
    let total_utf16: usize = text.chars().map(char::len_utf16).sum();
    if start >= end || end > total_utf16 {
        return None;
    }
    let mut utf16_pos = 0usize;
    let mut byte_start = None;
    let mut byte_end = None;
    for (byte_idx, ch) in text.char_indices() {
        if utf16_pos == start {
            byte_start = Some(byte_idx);
        }
        if utf16_pos == end {
            byte_end = Some(byte_idx);
            break;
        }
        utf16_pos += ch.len_utf16();
    }
    if byte_end.is_none() && utf16_pos == end {
        byte_end = Some(text.len());
    }
    let (s, e) = (byte_start?, byte_end?);
    Some(text[s..e].to_owned())
}

fn build_profile_from_json(
    item: &V,
    target_lang: &str,
    concurrency: usize,
) -> Result<translation::Profile> {
    let id = item["id"].as_str().context("invalid_profile")?.trim();
    let kind = item["kind"].as_str().unwrap_or("openai_compatible");
    let protocol = match kind {
        "deepl" | "anthropic" | "gemini" => kind,
        "openai_compatible" | "openai-compatible" | "openai" => "openai-compatible",
        _ => anyhow::bail!("invalid_profile"),
    };
    let base_url = item["baseUrl"].as_str().unwrap_or_default().trim();
    let model = item["model"].as_str().unwrap_or_default().trim();
    Ok(translation::Profile {
        id: id.to_owned(),
        name: item["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| default_preset_name(id))
            .to_owned(),
        protocol: protocol.to_owned(),
        preset_id: item["presetId"].as_str().map(str::to_owned),
        base_url: base_url.to_owned(),
        model: model.to_owned(),
        system_prompt: item["systemPrompt"].as_str().unwrap_or_default().to_owned(),
        temperature: item["temperature"].as_f64().unwrap_or(0.2) as f32,
        concurrency: concurrency.clamp(1, 4),
        target_language: target_lang.to_owned(),
        proxy: item.get("proxy").filter(|v| !v.is_null()).cloned(),
        allow_local: item
            .get("allowLocal")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    })
}

pub(crate) fn storage_get_locations(c: &Client, app: &AppHandle) -> Result<V> {
    storage_loc::ensure_schema(&c.personal.db)?;
    let default_root = native::default_data_root(app)?;
    let is_default = c
        .root
        .canonicalize()
        .ok()
        .zip(default_root.canonicalize().ok())
        .map_or(c.root == default_root, |(a, b)| a == b);
    let root_name = c
        .root
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("应用数据目录")
        .to_owned();
    let root_backend = if cfg!(target_os = "ios") {
        "ios_sandbox"
    } else {
        "local_fs"
    };
    let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
    let mut items = vec![json!({
        "id": "data_root",
        "kind": "data_root",
        "backend": root_backend,
        "displayName": if is_default { "默认数据目录".to_owned() } else { root_name },
        "locator": c.root.to_string_lossy(),
        "state": "ready",
        "isDefault": is_default,
        "updatedAt": now_ms
    })];
    for loc in storage_loc::list(&c.personal.db)? {
        if loc.kind == "personal" {
            continue;
        }
        let (kind, backend, state) = if loc.kind == "saf" {
            let ok = native::check_storage_grant(app, &loc.uri);
            (
                "books_dir",
                "android_saf",
                if ok { "ready" } else { "permission_lost" },
            )
        } else {
            let ok = Path::new(&loc.uri).is_dir();
            (
                "books_dir",
                "local_fs",
                if ok { "ready" } else { "missing" },
            )
        };
        items.push(json!({
            "id": loc.id,
            "kind": kind,
            "backend": backend,
            "displayName": loc.display_name,
            "locator": loc.uri,
            "state": state,
            "isDefault": false,
            "updatedAt": now_ms
        }));
    }
    Ok(V::Array(items))
}

pub(crate) fn storage_pick_location(app: &AppHandle, kind: &str) -> Result<V> {
    ensure!(
        matches!(kind, "data_root" | "books_dir" | "backup_dir"),
        "invalid_location_kind"
    );
    let Some((locator, display_name)) = native::pick_directory(app, kind)? else {
        return Ok(V::Null);
    };
    let ticket_id = uuid::Uuid::new_v4().to_string();
    {
        let mut map = PICK_TICKETS.lock().unwrap_or_else(|p| p.into_inner());
        prune_tickets(&mut map);
        map.insert(
            ticket_id.clone(),
            PickTicket {
                kind: kind.to_owned(),
                locator: locator.clone(),
                display_name: display_name.clone(),
                created: Instant::now(),
            },
        );
    }
    Ok(json!({
        "ticketId": ticket_id,
        "displayName": display_name,
        "locator": locator,
        "availableBytes": null
    }))
}

pub(crate) fn storage_open_location(c: &Client, _app: &AppHandle, location_id: &str) -> Result<V> {
    if location_id == "data_root" {
        native::open_directory(&c.root)?;
        return Ok(V::Null);
    }
    storage_loc::ensure_schema(&c.personal.db)?;
    let loc = storage_loc::list(&c.personal.db)?
        .into_iter()
        .find(|item| item.id == location_id)
        .context("location_not_found")?;
    if loc.kind != "saf" {
        native::open_directory(Path::new(&loc.uri))?;
    }
    Ok(V::Null)
}

pub(crate) fn storage_migrate(
    state: &State,
    app: &AppHandle,
    ticket_id: &str,
    mode: &str,
) -> Result<V> {
    ensure!(matches!(mode, "move" | "copy"), "invalid_mode");
    let ticket = {
        let mut map = PICK_TICKETS.lock().unwrap_or_else(|p| p.into_inner());
        prune_tickets(&mut map);
        map.remove(ticket_id).context("ticket_not_found")?
    };

    if ticket.kind == "books_dir" {
        state.local(|c| {
            storage_loc::ensure_schema(&c.personal.db)?;
            let kind = if cfg!(target_os = "android") && ticket.locator.starts_with("content://") {
                "saf"
            } else {
                "library"
            };
            storage_loc::save(
                &c.personal.db,
                &storage_loc::Location {
                    id: "books_dir".into(),
                    kind: kind.into(),
                    uri: ticket.locator.clone(),
                    display_name: ticket.display_name.clone(),
                    enabled: true,
                },
            )
        })?;
        let job = jobs::JOBS.start(Some(app.clone()), "done", 1, None)?;
        job.mark_committed();
        job.progress("done", 1, 1);
        job.finish(Ok(json!({ "linked": true, "kind": "books_dir" })));
        return Ok(json!({ "jobId": job.id }));
    }

    ensure!(
        cfg!(desktop) && ticket.kind == "data_root",
        "storage_location_unsupported"
    );
    let default_root = native::default_data_root(app)?;
    let target = PathBuf::from(&ticket.locator);
    let cleanup = mode == "move";
    let job = jobs::JOBS.start(Some(app.clone()), "prepare", 0, None)?;
    let job_id = job.id.clone();
    let app_clone = app.clone();
    std::thread::spawn(move || {
        let state = app_clone.state::<State>();
        let outcome: Result<V> = (|| {
            // Quiesce import & BYOS lanes before taking exclusive ownership of State.client.
            let _imports_guard = state
                .imports
                .try_lock()
                .map_err(|_| anyhow::anyhow!("migration_busy"))?;
            let _sync_guard = state
                .sync
                .try_lock()
                .map_err(|_| anyhow::anyhow!("migration_busy"))?;
            let _fts_pause = crate::library_ops::pause_fts_for_move();
            let mut guard = state.client.lock().map_err(|_| anyhow::anyhow!("locked"))?;
            let old_client = guard.as_ref().context("client_unavailable")?;
            // Ensure no other SQLite writer holds WAL pages before closing handles.
            for p in old_client.parts() {
                let busy: i64 =
                    p.db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))?;
                ensure!(busy == 0, "migration_busy");
            }
            let old_client = guard.take().context("client_unavailable")?;
            let old_root = old_client.root.clone();
            old_client
                .host
                .close_many(old_client.sessions.values().map(String::as_str));
            drop(old_client);

            // Stage, verify and switch bootstrap WITHOUT deleting source files yet.
            let migrate_result = storage_loc::migrate::migrate(
                &default_root,
                &old_root,
                &target,
                false,
                &job.cancel,
                |phase, done, total| job.progress(phase, done, total),
            );

            match migrate_result {
                Ok(report) => {
                    // Validate that the new destination opens cleanly before any cleanup.
                    let reopened = Client::open(&app_clone, state.host.clone()).map(|mut next| {
                        next.sessions.fonts = state.fonts.clone();
                        next
                    });
                    match reopened {
                        Ok(client) => {
                            job.mark_committed();
                            *guard = Some(client);
                            *state.personal_only.lock().unwrap() = false;
                            drop(guard);
                            let mut old_removed = false;
                            if cleanup && old_root != target {
                                // Best-effort cleanup of old personal/accounts directories only after
                                // the new client is verified live. Keep storage-root.json in default_root.
                                let mut all_ok = true;
                                for sub in ["personal", "accounts"] {
                                    let p = old_root.join(sub);
                                    if p.exists() && std::fs::remove_dir_all(&p).is_err() {
                                        all_ok = false;
                                    }
                                }
                                old_removed = all_ok;
                            }
                            Ok(json!({
                                "files": report.files,
                                "bytes": report.bytes,
                                "oldRemoved": old_removed,
                                "root": target.to_string_lossy()
                            }))
                        }
                        Err(open_err) => {
                            // Roll back bootstrap pointer to old_root and restore the original Client.
                            let _ = storage_loc::bootstrap::save(
                                &default_root,
                                &storage_loc::bootstrap::Roots {
                                    root: old_root.clone(),
                                    last_known_good: old_root,
                                },
                            );
                            if let Ok(mut restored) = Client::open(&app_clone, state.host.clone()) {
                                restored.sessions.fonts = state.fonts.clone();
                                *guard = Some(restored);
                                *state.personal_only.lock().unwrap() = false;
                            }
                            Err(open_err)
                        }
                    }
                }
                Err(err) => {
                    if let Ok(mut restored) = Client::open(&app_clone, state.host.clone()) {
                        restored.sessions.fonts = state.fonts.clone();
                        *guard = Some(restored);
                        *state.personal_only.lock().unwrap() = false;
                    }
                    Err(err)
                }
            }
        })();
        crate::library_ops::ensure_background_workers(&app_clone);
        match outcome {
            Ok(val) => job.finish(Ok(val)),
            Err(err) => {
                let code = crate::safe_api_code(&err.to_string())
                    .unwrap_or_else(|| "storage_migrate_failed".into());
                job.finish(Err(&code));
            }
        }
    });
    Ok(json!({ "jobId": job_id }))
}

pub(crate) fn storage_compact(c: &mut Client, scope: &str, app: &AppHandle) -> Result<V> {
    #[cfg(target_os = "android")]
    let cache = app.path().cache_dir().ok();
    #[cfg(not(target_os = "android"))]
    let cache: Option<PathBuf> = {
        let _ = app;
        None
    };
    reader::storage::compact_storage(c, scope, cache.as_deref())
}

pub(crate) fn storage_get_book_usage(c: &Client, book_id: &str) -> Result<V> {
    reader::storage::book_usage(c, book_id)
}

pub(crate) fn storage_release_book_cache(
    c: &mut Client,
    book_id: &str,
    categories: &[String],
    app: &AppHandle,
) -> Result<V> {
    let mut res = reader::storage::release_book_cache(c, book_id, categories)?;
    let job = jobs::JOBS.start(Some(app.clone()), "release", 1, None)?;
    job.mark_committed();
    job.progress("release", 1, 1);
    job.finish(Ok(res.clone()));
    res["jobId"] = json!(job.id);
    Ok(res)
}

pub(crate) fn library_export_book(
    c: &Client,
    app: &AppHandle,
    book_id: &str,
    format: &str,
    destination: &str,
) -> Result<V> {
    ensure!(
        matches!(format, "original" | "epub" | "txt"),
        "invalid_format"
    );
    ensure!(
        matches!(destination, "share" | "save"),
        "invalid_destination"
    );
    let p = c.part(book_id)?;
    let (title, book_ref): (String, String) =
        p.db.query_row(
            "SELECT title,coalesce(remote_ref,id) FROM local_books WHERE id=?",
            [book_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .context("book_unavailable")?;
    let scope_key = p.scope.strip_prefix("acct:").map(str::to_owned);
    let book_key = (p.scope != "device").then_some(book_ref);
    let temp = match format {
        "original" => {
            #[cfg(target_os = "ios")]
            let mut access = native::ScopedAccess::new(app);
            export::resolver::OriginalFileResolver {
                db: &p.db,
                root: &p.dir,
            }
            .prepare_with(book_id, |uri| {
                #[cfg(target_os = "android")]
                if uri.starts_with("content://") {
                    return native::descriptor(app, uri, "r");
                }
                #[cfg(target_os = "ios")]
                if uri.starts_with("file://") {
                    let mut opts = tauri_plugin_fs::OpenOptions::new();
                    opts.read(true);
                    return access.open(tauri_plugin_fs::FilePath::Url(uri.parse()?), opts);
                }
                let path = Path::new(uri);
                ensure!(
                    path.is_absolute() && path.is_file() && !path.is_symlink(),
                    "original_missing"
                );
                Ok(std::fs::File::open(path)?)
            })?
        }
        "epub" => export::epub_pack::pack(&p.db, &p.dir, book_id, export::epub_pack::Format::Epub)?,
        "txt" => export::epub_pack::pack(&p.db, &p.dir, book_id, export::epub_pack::Format::Txt)?,
        _ => unreachable!(),
    };
    let state = app.state::<State>();
    let epoch = state
        .privacy
        .lock()
        .ok()
        .and_then(|mut a| a.resource_epoch())
        .context("app_locked")?;
    let ext = temp
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or(match format {
            "txt" => "txt",
            _ => "epub",
        })
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "epub" => "application/epub+zip",
        "txt" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "cbz" | "zip" => "application/zip",
        "mobi" => "application/x-mobipocket-ebook",
        "azw3" => "application/vnd.amazon.ebook",
        _ => "application/octet-stream",
    };
    let filename = format!("{title}.{ext}");
    native::deliver_book_export(
        app,
        temp.as_ref(),
        &filename,
        mime,
        destination,
        book_key.as_deref(),
        scope_key.as_deref(),
        || {
            let current_epoch = state
                .privacy
                .lock()
                .ok()
                .and_then(|mut a| a.resource_epoch());
            ensure!(current_epoch == Some(epoch), "app_locked");
            state.local(|client| {
                let _ = client.part(book_id)?;
                Ok(())
            })
        },
    )
}

pub(crate) fn reader_get_images(c: &mut Client, book_id: &str) -> Result<V> {
    reader::illustrations::list_book_images(c, book_id)
}

pub(crate) fn reader_save_image(
    c: &mut Client,
    app: &AppHandle,
    book_id: &str,
    image_id: &str,
) -> Result<V> {
    let p = c.part(book_id)?;
    let book_ref: String =
        p.db.query_row(
            "SELECT coalesce(remote_ref,id) FROM local_books WHERE id=?",
            [book_id],
            |r| r.get(0),
        )
        .context("book_unavailable")?;
    let scope_key = p.scope.strip_prefix("acct:").map(str::to_owned);
    let book_key = (p.scope != "device").then_some(book_ref);
    let (mime, bytes) = reader::illustrations::read_book_image(c, book_id, image_id)?;
    let state = app.state::<State>();
    let epoch = state
        .privacy
        .lock()
        .ok()
        .and_then(|mut a| a.resource_epoch())
        .context("app_locked")?;
    let ext = match mime.as_str() {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    };
    let filename = format!("powlshaw-illustration.{ext}");
    native::save_image_bytes(
        app,
        &filename,
        &bytes,
        &mime,
        book_key.as_deref(),
        scope_key.as_deref(),
        || {
            let current_epoch = state
                .privacy
                .lock()
                .ok()
                .and_then(|mut a| a.resource_epoch());
            ensure!(current_epoch == Some(epoch), "app_locked");
            state.local(|client| {
                let _ = client.part(book_id)?;
                Ok(())
            })
        },
    )
}

pub(crate) fn reader_upgrade_epub(c: &mut Client, book_id: &str) -> Result<V> {
    reader::illustrations::upgrade_epub(c, book_id)
}

pub(crate) fn translation_export_portable(c: &Client) -> Result<V> {
    let db = &c.personal.db;
    translation::ensure_schema(db)?;
    let excluded: Vec<_> = ps_sync_byos::extensions::excluded_books(db)?
        .into_iter()
        .collect();
    translation::Profile::export_portable(db, &excluded)
}

pub(crate) fn translation_apply_portable(c: &mut Client, profiles: &V) -> Result<V> {
    translation::ensure_schema(&c.personal.db)?;
    translation::Profile::apply_portable(&c.personal.db, &mut c.vault, profiles)
}

pub(crate) fn translation_get_settings(c: &Client) -> Result<V> {
    translation::ensure_schema(&c.personal.db)?;
    let raw_profiles = translation::profiles(&c.personal.db, &c.vault)?;
    let prefs = commands::get(
        &c.personal,
        "translation_prefs",
        json!({"targetLang": "zh-CN", "concurrency": 2}),
    )?;
    let target_lang = prefs["targetLang"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("zh-CN")
        .to_owned();
    let concurrency = prefs["concurrency"].as_u64().unwrap_or(2).clamp(1, 4);
    let mut active_id: Option<String> = None;
    let mut providers = Vec::with_capacity(raw_profiles.len());
    for item in raw_profiles {
        let id = item["id"].as_str().unwrap_or_default().to_owned();
        if item["active"] == true {
            active_id = Some(id.clone());
        }
        let kind = item["protocol"]
            .as_str()
            .filter(|s| matches!(*s, "deepl" | "anthropic" | "gemini"))
            .unwrap_or("openai_compatible");
        let name = item["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| default_preset_name(&id))
            .to_owned();
        let mut obj = json!({
            "id": id,
            "name": name,
            "kind": kind,
            "presetId": item["presetId"].as_str().unwrap_or(&id),
            "baseUrl": item["baseUrl"].as_str().unwrap_or_default(),
            "model": item["model"].as_str().unwrap_or_default(),
            "allowLocal":item["allowLocal"]==true,
            "enabled": true,
            "proxy": item["proxy"],
            "targetLanguage": item["targetLanguage"],
            "concurrency": item["concurrency"],
            "hasApiKey": item["hasApiKey"] == true
        });
        if let Some(prompt) = item["systemPrompt"].as_str().filter(|s| !s.is_empty()) {
            obj["systemPrompt"] = json!(prompt);
        }
        if let Some(temp) = item["temperature"].as_f64() {
            obj["temperature"] = json!(temp);
        }
        providers.push(obj);
    }
    Ok(json!({
        "activeProviderId": active_id,
        "bookSettings": translation::Profile::reader_book_settings(&c.personal.db)?,
        "readingHabits": ps_sync_byos::extensions::habits::export_habits(&c.personal.db)?,
        "targetLang": target_lang,
        "concurrency": concurrency,
        "providers": providers
    }))
}

pub(crate) fn translation_save_settings(c: &mut Client, args: &V) -> Result<V> {
    translation::ensure_schema(&c.personal.db)?;
    let settings = &args["settings"];
    let book_settings = settings
        .get("bookSettings")
        .filter(|v| !v.is_null())
        .map(|rows| rows.as_array().context("invalid_settings"))
        .transpose()?;
    let habits = settings
        .get("readingHabits")
        .filter(|v| !v.is_null())
        .map(|v| {
            serde_json::from_value::<ps_sync_byos::extensions::habits::PortableReadingHabitsV1>(
                v.clone(),
            )
            .map_err(|_| anyhow::anyhow!("invalid reading habits"))
        })
        .transpose()?;
    if let Some(value) = &habits {
        value.validate()?;
    }
    let target_lang = settings["targetLang"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("zh-CN");
    let concurrency = settings["concurrency"].as_u64().unwrap_or(2).clamp(1, 4) as usize;
    let active_id = settings["activeProviderId"].as_str();
    // Blank editor input keeps the saved key. Only clearKey explicitly removes it.
    let api_key = args
        .get("apiKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|key| !key.is_empty());
    let clear_key = args
        .get("clearKey")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let key_provider_id = args
        .get("keyProviderId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty());
    let providers = settings["providers"]
        .as_array()
        .context("invalid_settings")?;
    ensure!(
        !providers.is_empty() && providers.len() <= 32,
        "invalid_settings"
    );

    let key_target_id = if api_key.is_some() || clear_key {
        let target = key_provider_id.or(active_id).context("invalid_settings")?;
        ensure!(
            providers
                .iter()
                .filter(|p| p["id"].as_str() == Some(target))
                .count()
                == 1,
            "invalid_settings"
        );
        Some(target)
    } else {
        None
    };

    for item in providers {
        let profile = build_profile_from_json(item, target_lang, concurrency)?;
        let key_update = if Some(profile.id.as_str()) == key_target_id {
            if clear_key { Some("") } else { api_key }
        } else {
            None
        };
        translation::save_profile(&c.personal.db, &mut c.vault, &profile, key_update)?;
    }
    if let Some(id) = active_id
        && !id.is_empty()
    {
        translation::select_profile(&c.personal.db, id)?;
    }
    commands::set(
        &c.personal,
        "translation_prefs",
        &json!({ "targetLang": target_lang, "concurrency": concurrency }),
    )?;
    if let Some(rows) = book_settings {
        translation::Profile::save_reader_book_settings(&c.personal.db, rows)?;
    }
    if let Some(value) = &habits {
        ps_sync_byos::extensions::habits::apply_habits(&c.personal.db, value)?;
    }
    translation_get_settings(c)
}

fn load_translation_profile(c: &Client, provider_id: &str) -> Result<translation::Profile> {
    translation::ensure_schema(&c.personal.db)?;
    let raw: String = c
        .personal
        .db
        .query_row(
            "SELECT config FROM translation_profiles WHERE id=?1",
            [provider_id],
            |r| r.get(0),
        )
        .context("profile_not_found")?;
    Ok(serde_json::from_str(&raw)?)
}

struct OverlayStore<'a, S: KeyStore> {
    base: &'a S,
    override_key: Option<String>,
}

impl<S: KeyStore> KeyStore for OverlayStore<'_, S> {
    fn get(&self, key: &str) -> Result<Option<String>> {
        if let Some(val) = &self.override_key {
            return Ok(Some(val.clone()));
        }
        self.base.get(key)
    }
    fn set(&mut self, _key: &str, _value: &str) -> Result<()> {
        anyhow::bail!("read_only")
    }
    fn remove(&mut self, _key: &str) -> Result<()> {
        anyhow::bail!("read_only")
    }
}

pub(crate) fn translation_delete_profile(c: &mut Client, id: &str) -> Result<V> {
    translation::ensure_schema(&c.personal.db)?;
    translation::delete_profile(&c.personal.db, &mut c.vault, id)?;
    translation_get_settings(c)
}
pub(crate) fn translation_list_models(c: &Client, args: &V) -> Result<V> {
    let mut res = probe_translation(c, args, true)?;
    if !res["models"].is_array() {
        res["models"] = json!([]);
    }
    Ok(res)
}
pub(crate) fn translation_test(c: &Client, args: &V) -> Result<V> {
    probe_translation(c, args, false)
}
fn probe_translation(c: &Client, args: &V, models: bool) -> Result<V> {
    let started = Instant::now();
    let provider_id = text(args, "providerId")?;
    let draft_key = args
        .get("apiKey")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .map(str::to_owned);
    let profile = if let Some(draft) = args.get("draft").filter(|v| v.is_object()) {
        let target_lang = draft["targetLang"].as_str().unwrap_or("zh-CN");
        let concurrency = draft["concurrency"].as_u64().unwrap_or(2) as usize;
        match build_profile_from_json(draft, target_lang, concurrency) {
            Ok(p) => p,
            Err(_) => {
                return Ok(json!({
                    "ok": false,
                    "latencyMs": started.elapsed().as_millis() as u64,
                    "errorCode": "invalid_profile",
                    "message": translation_error_message("invalid_profile")
                }));
            }
        }
    } else {
        match load_translation_profile(c, provider_id) {
            Ok(p) => p,
            Err(_) => {
                return Ok(json!({
                    "ok": false,
                    "latencyMs": started.elapsed().as_millis() as u64,
                    "errorCode": "profile_not_found",
                    "message": "请先保存翻译接口配置后再测试连接。"
                }));
            }
        }
    };
    ensure!(profile.id == provider_id, "invalid_profile");
    let draft_key = if draft_key.is_none()
        && let Ok(previous) = load_translation_profile(c, provider_id)
        && previous.same_origin(&profile)
        && previous.slot() != profile.slot()
    {
        c.vault
            .get(&previous.slot())
            .map_err(|_| anyhow::anyhow!("keystore_error"))?
    } else {
        draft_key
    };
    let store = OverlayStore {
        base: &c.vault,
        override_key: draft_key,
    };
    let result = if models {
        translation::list_models(&profile, &store)
            .map(|ids| json!({"models":ids,"message":"已获取模型列表"}))
    } else {
        translation::test_provider_sample(&profile, &store)
            .map(|sample| json!({"sample":sample.trim(),"message":"连接成功"}))
    };
    match result {
        Ok(mut value) => {
            value["ok"] = json!(true);
            value["latencyMs"] = json!(started.elapsed().as_millis() as u64);
            Ok(value)
        }
        Err(err) => {
            let code =
                crate::safe_api_code(&err.to_string()).unwrap_or_else(|| "provider_error".into());
            Ok(json!({
                "ok": false,
                "latencyMs": started.elapsed().as_millis() as u64,
                "errorCode": code,
                "message": translation_error_message(&code)
            }))
        }
    }
}

pub(crate) fn translation_start(c: &Client, app: &AppHandle, req_val: &V) -> Result<V> {
    let book_id = text(req_val, "bookId")?.to_owned();
    let chapter_key = text(req_val, "chapterKey")?.to_owned();
    let provider_id = text(req_val, "providerId")?;
    let target_lang = text(req_val, "targetLang")?.to_owned();
    let mode = text(req_val, "mode")?.to_owned();
    let generation = req_val["generation"].as_u64().context("generation")?;
    let p = c.part(&book_id)?;
    let book_ref: String =
        p.db.query_row(
            "SELECT coalesce(remote_ref,id) FROM local_books WHERE id=?",
            [&book_id],
            |r| r.get(0),
        )
        .context("book_unavailable")?;
    let profile = load_translation_profile(c, provider_id)?;

    let spine_id: String = p
        .db
        .query_row(
            "SELECT id FROM spine_items WHERE book_id=?1 AND (stable_chapter_key=?2 OR href=?2 OR id=?2) ORDER BY ordinal LIMIT 1",
            rusqlite::params![&book_id, &chapter_key],
            |r| r.get(0),
        )
        .context("chapter_not_found")?;
    let texts = req_val["texts"].as_array();
    let indices = req_val["paragraphs"].as_array();
    let content = if texts.is_none() {
        Some(ps_db::content::read_chapter_content(&p.db, &spine_id)?)
    } else {
        None
    };
    let mut paragraphs = Vec::new();
    match mode.as_str() {
        "selection" => {
            let sel = &req_val["selection"];
            let idx = sel["paragraphIndex"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .context("invalid_selection")?;
            let start = sel["startUtf16"].as_u64().context("invalid_selection")? as usize;
            let end = sel["endUtf16"].as_u64().context("invalid_selection")? as usize;
            ensure!(start < end, "invalid_selection");
            let slice = if let Some(direct) = texts {
                ensure!(direct.len() == 1, "invalid_selection");
                let s = direct[0].as_str().context("invalid_selection")?;
                ensure!(s.encode_utf16().count() == end - start, "invalid_selection");
                s.to_owned()
            } else {
                let para = content
                    .as_ref()
                    .and_then(|c| c.paragraphs.get(idx as usize))
                    .context("invalid_selection")?;
                slice_utf16(para, start, end).context("invalid_selection")?
            };
            ensure!(!slice.trim().is_empty(), "empty_translation_request");
            paragraphs.push(translation::Paragraph {
                paragraph_index: idx,
                text: slice,
            });
        }
        "visible" | "retry" => {
            let count = texts.or(indices).context("invalid_request")?.len();
            ensure!(
                count <= 512 && indices.is_none_or(|v| v.len() == count),
                "invalid_request"
            );
            let mut seen = std::collections::HashSet::new();
            for i in 0..count {
                let idx = if let Some(ids) = indices {
                    ids[i]
                        .as_u64()
                        .and_then(|v| u32::try_from(v).ok())
                        .context("invalid_request")?
                } else {
                    i as u32
                };
                let text = if let Some(direct) = texts {
                    direct[i].as_str().context("invalid_request")?
                } else {
                    content
                        .as_ref()
                        .and_then(|c| c.paragraphs.get(idx as usize))
                        .context("invalid_paragraph_index")?
                        .as_str()
                };
                if !text.trim().is_empty() && seen.insert(idx) {
                    paragraphs.push(translation::Paragraph {
                        paragraph_index: idx,
                        text: text.to_owned(),
                    });
                }
            }
        }
        _ => anyhow::bail!("invalid_request"),
    }
    ensure!(
        paragraphs.iter().all(|p| p.text.len() <= 131072),
        "paragraph_too_long"
    );
    ensure!(!paragraphs.is_empty(), "empty_translation_request");

    let state = app.state::<State>();
    let privacy_epoch = state
        .privacy
        .lock()
        .ok()
        .and_then(|mut a| a.resource_epoch())
        .context("app_locked")?;
    let reconciler = c.reconciler.clone();
    let is_account = p.scope != "device";

    let request = translation::Request {
        generation,
        mode,
        book_id: book_id.clone(),
        chapter_key,
        target_language: target_lang,
        paragraphs,
    };
    let job = translation::start(Some(app.clone()), &p.scope, &request)?;
    let job_id = job.id.clone();
    let dir = p.dir.clone();
    let scope = p.scope.clone();
    let app_clone = app.clone();
    std::thread::spawn(move || {
        let setup: Result<()> = (|| {
            let partition = Partition::attach(&dir, &scope)?;
            translation::ensure_schema(&partition.db)?;
            let vault = native::vault(&app_clone);
            let allow = || -> Result<()> {
                let st = app_clone.state::<State>();
                let current_epoch = st.privacy.lock().ok().and_then(|mut a| a.resource_epoch());
                ensure!(current_epoch == Some(privacy_epoch), "app_locked");
                if is_account {
                    let gate = reconciler.lock().map_err(|_| anyhow::anyhow!("locked"))?;
                    ensure!(
                        !gate.denied(&book_id) && !gate.denied(&book_ref),
                        "book_taken_down"
                    );
                    drop(gate);
                    let same_session = st
                        .client
                        .lock()
                        .ok()
                        .and_then(|g| {
                            g.as_ref()
                                .map(|c| std::sync::Arc::ptr_eq(&c.reconciler, &reconciler))
                        })
                        .unwrap_or(false);
                    ensure!(same_session, "session_changed");
                }
                Ok(())
            };
            let _ = translation::run_guarded(
                &partition.db,
                &vault,
                &profile,
                &request,
                &job,
                &app_clone,
                allow,
            );
            Ok(())
        })();
        if let Err(err) = setup {
            let code = crate::safe_api_code(&err.to_string())
                .unwrap_or_else(|| "translation_failed".into());
            job.finish(Err(&code));
        }
    });
    Ok(json!({ "jobId": job_id }))
}

pub(crate) fn translation_clear_cache(c: &Client, args: &V) -> Result<V> {
    let book_id = args.get("bookId").and_then(|v| v.as_str());
    let provider_id = args.get("providerId").and_then(|v| v.as_str());
    let mut removed = 0usize;
    for p in c.parts() {
        translation::ensure_schema(&p.db)?;
        removed += translation::clear_cache(&p.db, book_id, provider_id)?;
    }
    Ok(json!({ "removed": removed }))
}

const FONT_LISTS: [(&str, &str); 3] = [
    ("favorites", "font_favorites_v1"),
    ("recents", "font_recents_v1"),
    ("groups", "font_groups_v1"),
];

fn font_setting(db: &Connection, key: &str) -> Result<Option<V>> {
    ps_sync_byos::extensions::client_setting(db, key)
}

fn set_font_setting(db: &Connection, key: &str, data: &V) -> Result<()> {
    db.execute(
        "INSERT INTO client_settings(key,value) VALUES(?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, data.to_string()],
    )?;
    Ok(())
}

fn custom_family(value: &V) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

// Match the sparse v2 projection used by the library journal. Construct each
// group from known portable fields, including when reading an older client.
fn portable_typography(data: &V) -> Result<V> {
    ensure!(data["version"] == 2, "invalid_typography");
    let mut result = json!({"version": 2});
    for (group, keys) in [
        (
            "font",
            &["family", "weight", "visualScale", "publisherMode"][..],
        ),
        (
            "paragraph",
            &[
                "lineHeight",
                "paragraphBefore",
                "paragraphAfter",
                "letterSpacing",
                "wordSpacing",
                "firstLineIndent",
                "textAlign",
            ][..],
        ),
        ("layout", &["writingDirection"][..]),
    ] {
        for &key in keys {
            let Some(value) = data[group].get(key) else {
                continue;
            };
            if key == "family" && (custom_family(value) || !font_identifier(value)) {
                continue;
            }
            result[group][key] = if key == "publisherMode" && value == "body" {
                json!("smart")
            } else {
                value.clone()
            };
        }
    }
    ensure!(
        ps_sync_byos::valid_typography_v2(&result),
        "invalid_typography"
    );
    Ok(result)
}

fn merge_typography(mut local: V, incoming: &V) -> Result<V> {
    let patch = portable_typography(incoming)?;
    ensure!(local["version"] == 2, "invalid_typography");
    for group in ["font", "paragraph", "layout"] {
        if let Some(fields) = patch[group].as_object() {
            ensure!(
                local[group].is_null() || local[group].is_object(),
                "invalid_typography"
            );
            for (key, value) in fields {
                if key == "family" && custom_family(&local[group][key]) {
                    continue;
                }
                local[group][key] = value.clone();
            }
        }
    }
    Ok(local)
}

fn font_identifier(value: &V) -> bool {
    value.as_str().is_some_and(|s| {
        !s.is_empty()
            && !custom_family(value)
            && ps_sync_byos::extensions::translation::portable_text(s)
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    })
}

fn portable_font_list(kind: &str, data: &V) -> Result<V> {
    let items = data.as_array().context("invalid_font_settings")?;
    ensure!(items.len() <= 4096, "invalid_font_settings");
    let mut out = Vec::new();
    for item in items {
        if font_identifier(item) {
            out.push(item.clone());
        } else if kind == "groups" && font_identifier(&item["id"]) {
            let Some(name) = item["name"].as_str().filter(|s| {
                !s.is_empty()
                    && s.len() <= 256
                    && ps_sync_byos::extensions::translation::portable_text(s)
                    && !s.contains(['/', '\\', ':', '@', '%'])
                    && !s.chars().any(char::is_control)
            }) else {
                continue;
            };
            let mut group = json!({"id":item["id"], "name":name});
            for key in ["fontKeys", "fontIds", "fonts", "members"] {
                if let Some(fonts) = item[key].as_array() {
                    group[key] = V::Array(
                        fonts
                            .iter()
                            .filter(|f| font_identifier(f))
                            .cloned()
                            .collect(),
                    );
                }
            }
            out.push(group);
        } else if kind == "recents" && font_identifier(&item["fontKey"]) {
            let mut recent = json!({"fontKey":item["fontKey"]});
            if let Some(time) = item["usedAt"].as_u64() {
                recent["usedAt"] = json!(time);
            }
            out.push(recent);
        }
    }
    Ok(V::Array(out))
}

fn has_preferences(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='preferences')",
        [],
        |r| r.get(0),
    )?)
}

fn valid_font_target(kind: &str, id: &str) -> bool {
    (kind == "global" && id == "reader")
        || (kind == "book"
            && !id.is_empty()
            && id.len() <= 256
            && !id.contains(['/', '\\', '@'])
            && ps_sync_byos::extensions::translation::portable_text(id)
            && !id.chars().any(char::is_control))
}

fn export_fonts(db: &Connection) -> Result<V> {
    let mut bundle = json!({});
    for (field, key) in FONT_LISTS {
        let data = font_setting(db, key)?.unwrap_or_else(|| json!([]));
        bundle[field] = portable_font_list(field, &data)?;
    }
    let mut prefs = Vec::new();
    let mut has_global = false;
    if has_preferences(db)? {
        let excluded = ps_sync_byos::extensions::excluded_books(db)?;
        let mut q = db.prepare(
            "SELECT target_kind,target_id,value_json FROM preferences
             WHERE key='typography.v2' AND scope_key='device' ORDER BY target_kind,target_id",
        )?;
        let mut rows = q.query([])?;
        while let Some(row) = rows.next()? {
            let kind: String = row.get(0)?;
            let id: String = row.get(1)?;
            if !valid_font_target(&kind, &id) || (kind == "book" && excluded.contains(&id)) {
                continue;
            }
            let data: V = serde_json::from_str(&row.get::<_, String>(2)?)?;
            has_global |= kind == "global";
            prefs
                .push(json!({"targetKind":kind,"targetId":id,"value":portable_typography(&data)?}));
        }
    }
    if !has_global && let Some(data) = font_setting(db, "typography.v2")? {
        prefs.push(json!({
            "targetKind":"global","targetId":"reader","value":portable_typography(&data)?
        }));
    }
    bundle["preferences"] = V::Array(prefs);
    Ok(bundle)
}

fn apply_fonts(db: &Connection, bundle: &V) -> Result<V> {
    let prefs = bundle["preferences"]
        .as_array()
        .context("invalid_font_settings")?;
    let tx = db.unchecked_transaction()?;
    let sparse = has_preferences(&tx)?;
    let mut seen = std::collections::HashSet::new();
    for row in prefs {
        let kind = row["targetKind"].as_str().context("invalid_font_target")?;
        let id = row["targetId"].as_str().context("invalid_font_target")?;
        ensure!(
            valid_font_target(kind, id) && seen.insert((kind, id)),
            "invalid_font_target"
        );
        let global = kind == "global";
        let setting = if global {
            font_setting(&tx, "typography.v2")?
        } else {
            None
        };
        if global {
            let local = setting.clone().unwrap_or_else(|| json!({"version":2}));
            set_font_setting(
                &tx,
                "typography.v2",
                &merge_typography(local, &row["value"])?,
            )?;
        }
        if sparse {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT value_json FROM preferences WHERE scope_key='device'
                 AND target_kind=? AND target_id=? AND key='typography.v2'",
                    params![kind, id],
                    |r| r.get(0),
                )
                .optional()?;
            let local = match raw {
                Some(s) => serde_json::from_str(&s)?,
                None => setting.unwrap_or_else(|| json!({"version":2})),
            };
            let merged = merge_typography(local, &row["value"])?;
            tx.execute(
                "INSERT INTO preferences(scope_key,target_kind,target_id,key,value_json)
                 VALUES('device',?,?,'typography.v2',?)
                 ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET
                 value_json=excluded.value_json, revision=preferences.revision+1
                 WHERE preferences.value_json<>excluded.value_json",
                params![kind, id, merged.to_string()],
            )?;
        } else {
            ensure!(global, "missing_preferences");
        }
    }
    for (field, key) in FONT_LISTS {
        let data = portable_font_list(field, &bundle[field])?;
        ensure!(data == bundle[field], "invalid_font_settings");
        set_font_setting(&tx, key, &data)?;
    }
    tx.commit()?;
    Ok(json!({"applied": prefs.len()}))
}

pub(crate) fn font_export_portable(c: &Client) -> Result<V> {
    export_fonts(&c.personal.db)
}

pub(crate) fn font_apply_portable(c: &Client, bundle: &V) -> Result<V> {
    apply_fonts(&c.personal.db, bundle)
}

pub(crate) fn dictionary_export_catalog(c: &Client) -> Result<V> {
    Ok(serde_json::to_value(dictionary::export_catalog(
        &c.personal.db,
        &c.personal.dir,
    )?)?)
}

pub(crate) fn dictionary_apply_catalog(c: &Client, catalog: &V) -> Result<V> {
    let entries: Vec<dictionary::PortableDictionaryV1> = serde_json::from_value(catalog.clone())
        .map_err(|_| anyhow::anyhow!("invalid_dictionary_catalog"))?;
    dictionary::apply_catalog(&c.personal.db, &entries)?;
    Ok(json!({"applied": entries.len()}))
}

pub(crate) fn dictionary_list(c: &Client) -> Result<V> {
    Ok(V::Array(dictionary::list_merged(
        &c.personal.db,
        &c.personal.dir,
    )?))
}

pub(crate) fn dictionary_import(c: &Client, app: &AppHandle, source: &V) -> Result<V> {
    dictionary::ensure_schema(&c.personal.db)?;
    let folder = source.as_str() == Some("folder");
    let tmp_root = c.personal.dir.join("tmp");
    std::fs::create_dir_all(&tmp_root)?;
    let stage = tempfile::tempdir_in(&tmp_root)?;
    let Some((paths, name)) = native::pick_dictionary_sources(app, folder, stage.path())? else {
        return Ok(json!({ "imported": 0, "cancelled": true }));
    };
    let id = dictionary::import(&c.personal.db, &c.personal.dir, &paths, &name)?;
    let list = dictionary_list(c)?;
    if let Some(found) = list
        .as_array()
        .and_then(|arr| arr.iter().find(|item| item["id"] == id))
    {
        return Ok(found.clone());
    }
    Ok(json!({ "imported": 1 }))
}

pub(crate) fn dictionary_configure(c: &Client, items_val: &V) -> Result<V> {
    dictionary::ensure_schema(&c.personal.db)?;
    let items = items_val.as_array().context("invalid_items")?;
    let mut parsed: Vec<(String, bool, i64)> = Vec::with_capacity(items.len());
    for item in items {
        let id = item["id"].as_str().context("invalid_id")?.to_owned();
        let enabled = item["enabled"].as_bool().unwrap_or(true);
        let sort_order = item["sortOrder"].as_i64().unwrap_or(0);
        parsed.push((id, enabled, sort_order));
    }
    dictionary::configure(&c.personal.db, &parsed)?;
    dictionary_list(c)
}

pub(crate) fn dictionary_remove(c: &Client, dictionary_id: &str) -> Result<V> {
    dictionary::ensure_schema(&c.personal.db)?;
    dictionary::remove(&c.personal.db, &c.personal.dir, dictionary_id)?;
    Ok(V::Null)
}

pub(crate) fn dictionary_lookup(c: &Client, args: &V) -> Result<V> {
    dictionary::ensure_schema(&c.personal.db)?;
    let term = text(args, "term")?.trim();
    let limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .unwrap_or(16)
        .clamp(1, 64) as usize;
    let raw = dictionary::lookup(&c.personal.db, &c.personal.dir, term)?;
    let folded_term = term.to_lowercase();
    let entries: Vec<V> = raw["results"]
        .as_array()
        .into_iter()
        .flatten()
        .take(limit)
        .map(|item| {
            let headword = item["word"].as_str().unwrap_or(term);
            let html = item["html"].as_str().unwrap_or_default();
            let matched_lemma = if headword.to_lowercase() != folded_term {
                Some(headword)
            } else {
                None
            };
            json!({
                "dictionaryId": item["dictionaryId"],
                "dictionaryName": item["name"],
                "headword": headword,
                "matchedLemma": matched_lemma,
                "definitionHtml": html,
                "definitionText": strip_html_tags(html)
            })
        })
        .collect();
    Ok(json!({
        "term": term,
        "entries": entries,
        "suggestions": raw["suggestions"]
    }))
}

#[cfg(test)]
mod font_tests {
    use super::*;

    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)")?;
        Ok(db)
    }

    #[test]
    fn extension_favorites_and_habits_reach_client_settings() -> Result<()> {
        use ps_sync_byos::extensions::{self, ExtensionPolicy, habits};
        let a = database()?;
        let b = database()?;
        set_font_setting(&a, "font_favorites_v1", &json!(["wenkai", "sans"]))?;
        let prefs = habits::PortableReadingHabitsV1 {
            idle_pause_minutes: Some(10),
            default_highlight_style: "line".into(),
            preferred_dictionary_ids: vec![],
            preferred_translation_profile: None,
            show_annotations_by_default: false,
        };
        habits::apply_habits(&a, &prefs)?;
        let policy = ExtensionPolicy::default();
        extensions::apply_extensions(&b, extensions::export_extensions(&a, policy)?, policy)?;
        assert_eq!(export_fonts(&b)?["favorites"], json!(["wenkai", "sans"]));
        assert_eq!(habits::export_habits(&b)?, Some(prefs));
        Ok(())
    }

    #[test]
    fn font_bundle_strips_device_fields_paths_and_normalizes_legacy_mode() -> Result<()> {
        let db = database()?;
        let data = json!({
            "version":2, "font":{"family":"wenkai","size":19,"weight":500,"publisherMode":"body"},
            "layout":{"columns":"double","columnGap":32,"maxLineWidth":34,"margins":{"top":8},
                      "writingDirection":"vertical-rl"},
            "paragraph":{"lineHeight":2.1},
            "navigation":{"turnMode":"slide","motionSpeed":"fast"},
            "statusBar":true
        });
        set_font_setting(&db, "typography.v2", &data)?;
        set_font_setting(
            &db,
            "font_favorites_v1",
            &json!(["wenkai", "file:///sample.ttf"]),
        )?;
        set_font_setting(
            &db,
            "font_groups_v1",
            &json!([{
                "id":"group","name":"Reading","fontKeys":["sans","../sample.ttf"],"path":"sample.ttf"
            }]),
        )?;
        let bundle = export_fonts(&db)?;
        assert_eq!(
            bundle["preferences"][0]["value"],
            json!({
                "version":2, "font":{"family":"wenkai","weight":500,"publisherMode":"smart"},
                "layout":{"writingDirection":"vertical-rl"}, "paragraph":{"lineHeight":2.1}
            })
        );
        assert_eq!(bundle["favorites"], json!(["wenkai"]));
        assert_eq!(bundle["groups"][0]["fontKeys"], json!(["sans"]));
        assert!(!bundle.to_string().contains("sample.ttf"));
        Ok(())
    }

    #[test]
    fn sparse_and_client_preferences_retain_their_own_sizes() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "CREATE TABLE preferences(scope_key TEXT,target_kind TEXT,target_id TEXT,key TEXT,
             value_json TEXT,revision INTEGER DEFAULT 1,PRIMARY KEY(scope_key,target_kind,target_id,key))"
        )?;
        set_font_setting(
            &db,
            "typography.v2",
            &json!({"version":2,"font":{"size":18}}),
        )?;
        db.execute(
            "INSERT INTO preferences(scope_key,target_kind,target_id,key,value_json)
             VALUES('device','global','reader','typography.v2',?)",
            [json!({"version":2,"font":{"size":22}}).to_string()],
        )?;
        let mut bundle = export_fonts(&db)?;
        assert_eq!(bundle["preferences"].as_array().unwrap().len(), 1);
        bundle["preferences"][0]["value"]["font"] = json!({"family":"sans","size":44});
        apply_fonts(&db, &bundle)?;
        let raw: String = db.query_row("SELECT value_json FROM preferences", [], |r| r.get(0))?;
        let sparse: V = serde_json::from_str(&raw)?;
        assert_eq!(sparse["font"], json!({"size":22,"family":"sans"}));
        let setting = font_setting(&db, "typography.v2")?.unwrap();
        assert_eq!(setting["font"], json!({"size":18,"family":"sans"}));
        Ok(())
    }

    #[test]
    fn apply_preserves_local_custom_family_and_layout_and_rolls_back_bad_lists() -> Result<()> {
        let db = database()?;
        let mut local = json!({
            "version":2,"font":{"family":"b".repeat(32),"size":17},
            "layout":{"columns":"single","margins":{"top":4}},
            "navigation":{"turnMode":"scroll","motionSpeed":"fast"}
        });
        set_font_setting(&db, "typography.v2", &local)?;
        let mut bundle = json!({
            "preferences":[{"targetKind":"global","targetId":"reader","value":{
                "version":2,"font":{"family":"sans","size":46,"publisherMode":"uniform"},
                "navigation":{"turnMode":"slide"},"layout":{"columns":"double"}
            }}],
            "favorites":["sans"],"recents":[],"groups":[]
        });
        apply_fonts(&db, &bundle)?;
        local["font"]["publisherMode"] = json!("uniform");
        assert_eq!(font_setting(&db, "typography.v2")?, Some(local.clone()));
        bundle["preferences"][0]["value"]["font"]["publisherMode"] = json!("preserve");
        bundle["groups"] = json!(["../bad"]);
        assert!(apply_fonts(&db, &bundle).is_err());
        assert_eq!(font_setting(&db, "typography.v2")?, Some(local));
        Ok(())
    }
}
