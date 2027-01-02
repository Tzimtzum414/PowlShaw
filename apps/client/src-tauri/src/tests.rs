use super::*;
use crate::commands::{Client, prepare};
use anyhow::Result;
use serde_json::json;
use std::collections::BTreeSet;

// The port uses shorthand properties and named values such as
// `base64: await blobBase64(file.slice(offset, end))`.
fn port_argument_keys(tail: &str) -> Vec<&str> {
    let args = tail.trim_start().trim_start_matches(',').trim_start();
    if args.starts_with(')') {
        return Vec::new();
    }
    if args.starts_with("options?.cacheOnly") {
        return vec!["cacheOnly"];
    }
    // Cancellation and Drive auth can omit the entire argument object.
    let args = args
        .strip_prefix("jobId ? ")
        .or_else(|| args.strip_prefix("options && "))
        .unwrap_or(args);
    assert!(
        args.starts_with('{'),
        "expected a literal argument object: {args:.80}"
    );
    // Conditional spreads contain nested object literals.
    let mut depth = 0;
    let end = args
        .find(|ch| {
            match ch {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
            depth == 0
        })
        .expect("expected a literal argument object");
    let properties = &args[1..end];
    let mut depth = 0;
    properties
        .split(|ch| match ch {
            '(' => {
                depth += 1;
                false
            }
            ')' => {
                depth -= 1;
                false
            }
            ',' => depth == 0,
            _ => false,
        })
        .map(|field| {
            let trimmed = field.trim();
            let trimmed = if trimmed.starts_with("...(") {
                trimmed
                    .split_once('{')
                    .and_then(|(_, s)| s.split_once('}'))
                    .expect("conditional property")
                    .0
                    .trim()
            } else {
                trimmed
            };
            trimmed
                .split_once(':')
                .map_or(trimmed, |(key, _)| key)
                .trim()
        })
        .filter(|key| !key.is_empty())
        .collect()
}

#[test]
fn port_matches_registered_names_arguments_and_local_permissions() -> Result<()> {
    let port = include_str!("../../src/ports/client-port.ts");
    let mut found = BTreeSet::new();
    // Only literal command names count. Skip generic declarations and dynamic forwarding.
    let adapters = ["tauriInvoke", "trackSession", "submit", "readCacheAware"];
    let calls = adapters.into_iter().flat_map(|adapter| {
        port.split(adapter).skip(1).filter_map(move |rest| {
            let rest = rest.trim_start();
            let args = if rest.starts_with('<') {
                rest.split_once(">(")?.1
            } else {
                rest.strip_prefix('(')?
            };
            Some((adapter, args.trim_start().strip_prefix('"')?))
        })
    });
    assert!(port.contains("tauriInvoke<T>(command, { ...args, operationId })"));
    for (adapter, call) in calls {
        let (name, tail) = call.split_once('"').unwrap();
        let mut keys = port_argument_keys(tail);
        if adapter == "submit" {
            keys.push("operationId");
        }
        if matches!(
            name,
            "byos_trigger_sync"
                | "byos_cancel_sync"
                | "storage_clear_cache"
                | "byos_clear_history"
                | "byos_network_changed"
        ) {
            let allowed = fields(name).unwrap();
            assert!(keys.iter().all(|key| allowed.contains(key)), "{name}");
        } else if name == "notes_export_markdown" {
            let allowed = fields(name).unwrap();
            assert!(keys.contains(&"markdown"), "{name}");
            assert!(keys.iter().all(|key| allowed.contains(key)), "{name}");
        } else {
            assert_eq!(fields(name), Some(keys.as_slice()), "{name}");
        }
        // Font imports and window/annotation reads each share a command.
        // Every invocation must still match the same argument allowlist above.
        let first = found.insert(format!("allow-{}", name.replace('_', "-")));
        assert!(
            first || matches!(name, "fonts_import_custom" | "reader_load_window"),
            "duplicate command: {name}"
        );
    }
    assert!(found.contains("allow-byos-gdrive-start-auth"));
    assert!(found.contains("allow-byos-onedrive-auth-start"));
    // These native extensions are also callable by newer ports. Check their
    // exact allowlists even when building with the previous compatible port.
    for (name, keys) in [
        (
            "byos_gdrive_start_auth",
            &["syncBookFiles", "autoSyncOnLaunch"] as &[&str],
        ),
        (
            "byos_onedrive_auth_start",
            &["customClientId", "syncBookFiles", "autoSyncOnLaunch"],
        ),
        (
            "byos_onedrive_auth_finish",
            &["code", "nonce", "syncBookFiles", "autoSyncOnLaunch"],
        ),
        ("byos_onedrive_auth_cancel", &["nonce"]),
        ("byos_diagnose_network", &["provider", "checkWrite"]),
        (
            "byos_network_changed",
            &[
                "networkType",
                "metered",
                "vpnActive",
                "httpProxy",
                "httpsProxy",
                "socksProxy",
                "pacUrl",
                "bypassList",
                "source",
            ],
        ),
        ("byos_detect_local_proxies", &[]),
        ("byos_cloud_quota", &[]),
        ("byos_clear_history", &["clearAudit", "clearHistory"]),
        (
            "export_notes_snapshot",
            &["records", "format", "fields", "public"],
        ),
    ] {
        assert_eq!(fields(name), Some(keys));
        found.insert(format!("allow-{}", name.replace('_', "-")));
    }
    for platform in [
        include_str!("../capabilities/desktop.json"),
        include_str!("../capabilities/mobile.json"),
    ] {
        let mut allowed = BTreeSet::new();
        for file in [platform, include_str!("../capabilities/default.json")] {
            let cap: Value = serde_json::from_str(file)?;
            assert_eq!(cap["windows"], json!(["main"]));
            assert!(cap.get("remote").is_none());
            for permission in cap["permissions"].as_array().unwrap() {
                let name = permission.as_str().unwrap();
                if !name.starts_with("core:window:")
                    && !matches!(
                        name,
                        "core:event:allow-listen" | "core:event:allow-unlisten"
                    )
                {
                    allowed.insert(name.to_owned());
                }
            }
        }
        assert_eq!(found, allowed);
    }
    Ok(())
}

#[test]
fn font_origin_and_byos_ipc_allowlists_match_the_port() {
    let commands: &[(&str, &[&str])] = &[
        ("fonts_list_custom", &["preferredIds"]),
        ("fonts_remove_custom_batch", &["ids"]),
        ("fonts_remove_custom", &["id"]),
        ("fonts_import_from_path", &["path"]),
        ("fonts_import_picker", &[]),
        (
            "fonts_import_chunk",
            &["filename", "transferId", "offset", "total", "base64"],
        ),
        ("api_origin_get", &[]),
        ("api_origin_set", &["origin"]),
        ("api_origin_probe", &["origin"]),
        ("byos_test_connection", &["input"]),
        (
            "media_share_png",
            &["filename", "base64Png", "bookKey", "scopeKey"],
        ),
        (
            "media_copy_png",
            &["filename", "base64Png", "bookKey", "scopeKey"],
        ),
        ("media_clear_share_cache", &["bookKey", "scopeKey"]),
        ("byos_update_policy", &["policy"]),
        ("byos_list_content", &[]),
        ("byos_delete_cloud_book", &["bookId"]),
    ];
    for &(name, keys) in commands {
        assert_eq!(fields(name), Some(keys), "{name}");
    }
}

#[test]
fn scoped_share_keys_are_optional_but_never_blank() {
    for field in ["bookKey", "scopeKey"] {
        for invalid in [json!(""), json!("  "), json!(12)] {
            assert!(crate::commands::share_keys(&json!({(field):invalid})).is_err());
        }
    }
    let args = json!({"bookKey":"book","scopeKey":"account"});
    let keys = crate::commands::share_keys(&args).unwrap();
    assert_eq!(keys, (Some("book"), Some("account")));
    assert_eq!(
        crate::native::png_payload("x", "png", keys.0, keys.1),
        json!({"filename":"x","base64Png":"png","bookKey":"book","scopeKey":"account"})
    );
    assert_eq!(
        crate::native::png_payload("x", "png", None, None),
        json!({"filename":"x","base64Png":"png"})
    );
}

#[test]
fn paginated_ipc_allowlists_accept_supported_salon_sorts() {
    let circle = fields("circle_list_feed").unwrap();
    assert_eq!(circle, &["filter", "pages", "sort", "cursor"]);
    assert!(!circle.contains(&"unknown"));

    let salon = fields("powlshaw_list_salon").unwrap();
    assert_eq!(
        salon,
        &["kind", "month", "pages", "sort", "cursor", "cacheOnly"]
    );
    assert!(!salon.contains(&"verifier"));
    for sort in [None, Some("recent"), Some("reply")] {
        let mut args = json!({
            "kind": "note",
            "month": "2026-12",
            "pages": 1,
            "cursor": null
        });
        if let Some(sort) = sort {
            args["sort"] = json!(sort);
        }
        assert_eq!(args.get("sort").and_then(|value| value.as_str()), sort);
        assert!(
            args.as_object()
                .unwrap()
                .keys()
                .all(|key| salon.contains(&key.as_str())),
            "sort={sort:?}"
        );
    }

    let notes = fields("notes_export_markdown").unwrap();
    assert_eq!(notes, &["markdown", "bookId", "scopeKey"]);
    assert!(!notes.contains(&"token"));
}

#[test]
fn coreading_download_and_cache_only_ipc_arguments_are_registered() {
    assert_eq!(fields("reading_get_download_states"), Some(&[][..]));
    assert_eq!(fields("reading_list_lobby"), Some(&["cacheOnly"][..]));
    assert_eq!(fields("powlshaw_list_bulletins"), Some(&["cacheOnly"][..]));
    assert_eq!(
        fields("powlshaw_list_salon"),
        Some(&["kind", "month", "pages", "sort", "cursor", "cacheOnly"][..])
    );
    assert_eq!(
        fields("powlshaw_list_library_works"),
        Some(&["editionSlug", "query", "cacheOnly"][..])
    );
}

#[test]
fn ipc_errors_keep_only_public_codes_and_safe_status() {
    let path_error = anyhow::anyhow!("C:\\private\\oauth\\verifier=secret");
    assert_eq!(
        request_error_code("reader_load_window", &path_error),
        "reader_load_window_failed"
    );

    let stop = anyhow::Error::new(ps_sync_byos::SyncCancelled).context("transfer");
    assert_eq!(
        request_error_code("byos_sync_book", &stop),
        "byos_sync_cancelled"
    );
    assert_eq!(
        request_error_code("byos_sync_book", &anyhow::anyhow!("SyncCancelled")),
        "byos_sync_book_failed"
    );
    let api = anyhow::Error::new(remote::ApiError("rate_limited:30:secret".into()));
    assert_eq!(
        request_error_code("byos_trigger_sync", &api),
        "rate_limited"
    );
    assert_eq!(
        safe_api_code("rate_limited:30"),
        Some("rate_limited:30".into())
    );
    assert_eq!(safe_api_code("oauth?code=secret"), None);
}

#[test]
fn pending_oauth_metadata_excludes_pkce_and_tokens() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let personal = ps_db::Partition::open(temp.path(), "device")?;
    prepare(&personal)?;
    crate::commands::set(
        &personal,
        "byos_gdrive_pkce",
        &json!({
            "nonce": "pending-nonce",
            "createdAtMs": 100,
            "verifier": "private-verifier",
            "accessToken": "private-token"
        }),
    )?;
    let metadata = native::pending_oauth_metadata(&personal)?.unwrap();
    assert_eq!(
        metadata,
        json!({"nonce":"pending-nonce","expiresAtMs":300100})
    );
    assert!(metadata.get("verifier").is_none());
    assert!(metadata.get("accessToken").is_none());
    Ok(())
}

#[test]
fn desktop_chrome_has_one_owner_for_window_actions() {
    let plugin = include_str!("window.js");
    let shell = include_str!("../../src/components/layout/AppShell.tsx");
    let app = include_str!("../../src/App.tsx");
    // A capture listener in the injected plugin used to intercept React clicks.
    assert!(!plugin.contains("\"click\"") && !plugin.contains("'click'"));
    assert!(!shell.contains("getCurrentWindow"));
    assert!(plugin.contains("plugin:window|set_decorations"));
    assert!(plugin.contains(".ps-reader-root"));
    assert!(plugin.contains("[data-ps-window-controls]"));
    assert!(shell.contains("data-ps-window-controls"));
    for (prop, action) in [
        ("Minimize", "minimize"),
        ("Maximize", "toggleMaximize"),
        ("Close", "close"),
    ] {
        let handler = format!("onClick={{onWindow{prop}}}");
        assert_eq!(shell.matches(handler.as_str()).count(), 1);
        let callback = format!("onWindow{prop}={{() => void windowAction(\"{action}\")}}");
        assert_eq!(app.matches(callback.as_str()).count(), 1);
    }
}

fn offline_client(root: &std::path::Path) -> Result<Client> {
    let personal = ps_db::Partition::open(&root.join("personal"), "device")?;
    prepare(&personal)?;
    Ok(Client {
        root: root.to_owned(),
        personal,
        account: None,
        vault: ps_keystore::native::SystemStore,
        host: Arc::default(),
        sessions: Default::default(),
        reconciler: Default::default(),
        epoch: Arc::default(),
        verified: false,
    })
}

#[test]
fn scoped_png_requires_current_account_and_live_reading_access() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut client = offline_client(root.path())?;
    let account = ps_db::Partition::open(&root.path().join("account"), "acct:user")?;
    prepare(&account)?;
    crate::commands::set(
        &account,
        "session",
        &json!({"authenticated":true,"accountScope":"user"}),
    )?;
    account.db.execute_batch(
        "INSERT INTO local_books(id,remote_ref,source_kind,stable_identity,title,format,
            created_at,enrolled,status,slug,availability)
         VALUES('b','ref','reading_book','reading:slug','Book','COREADING',0,1,'concluded','slug','ready');",
    )?;
    client.account = Some(account);
    let state = State::default();
    *state.client.lock().unwrap() = Some(client);
    let mut args =
        json!({"filename":"x.png","base64Png":"iVBORw0KGgo=","bookKey":"ref","scopeKey":"wrong"});
    let fail = |_: &str, _: Value| -> Result<Value> { panic!("unauthorized delivery") };
    assert!(state.run_media("media_share_png", &args, fail).is_err());
    args["scopeKey"] = json!("user");
    state.local(|c| {
        crate::commands::set(c.account.as_ref().unwrap(), "session", &Value::Null)?;
        assert_eq!(c.shelf(None)?[0]["coReadingScope"], "user");
        Ok(())
    })?;
    args["scopeKey"] = json!("other");
    assert!(state.run_media("media_copy_png", &args, fail).is_err());
    args["scopeKey"] = json!("user");
    let prepared = state.run_media("media_share_png", &args, |method, payload| {
        assert_eq!(method, "sharePng");
        Ok(payload)
    })?;
    state.local(|c| {
        c.account
            .as_ref()
            .unwrap()
            .record_denied_book("ref", Some("slug"), "taken_down")
    })?;
    state.invalidate_shares();
    assert!(
        state
            .present_png(prepared["generation"].as_u64().unwrap(), || panic!(
                "revoked"
            ))
            .is_err()
    );
    assert!(state.run_media("media_copy_png", &args, fail).is_err());
    Ok(())
}

#[test]
fn queued_native_handoff_checks_rust_before_platform_cleanup_arrives() -> Result<()> {
    use crate::native::{
        SHARE_FENCE,
        handoff::{ps_begin_png, ps_end_png},
    };
    let queued = SHARE_FENCE.current();
    let fresh = SHARE_FENCE.invalidate();
    assert!(!ps_begin_png(queued));
    assert!(ps_begin_png(fresh));
    assert!(!ps_begin_png(fresh));
    ps_end_png();
    assert!(ps_begin_png(fresh));
    ps_end_png();

    let state = State::default();
    let generation = state.share_fence().current();
    state.present_png(generation, || {
        let next = state.invalidate_shares();
        // Neither clearShareCache nor the file deletion worker has run yet.
        assert!(state.share_fence().authorize(generation).is_none());
        let handoff = state.share_fence().authorize(next).unwrap();
        assert!(state.share_fence().authorize(next).is_none());
        drop(handoff);
        assert!(state.share_fence().authorize(next).is_some());
        Ok(Value::Null)
    })?;
    Ok(())
}

#[test]
fn pending_native_png_does_not_block_clear_or_allow_late_delivery() -> Result<()> {
    use std::{sync::mpsc, time::Duration};
    let root = tempfile::tempdir()?;
    let state = State::default();
    *state.client.lock().unwrap() = Some(offline_client(root.path())?);
    let args = json!({"filename":"test.png","base64Png":"iVBORw0KGgo="});
    for command in ["media_share_png", "media_copy_png"] {
        let (ready, waiting) = mpsc::channel();
        let (resume, paused) = mpsc::channel();
        std::thread::scope(|threads| -> Result<()> {
            let state = &state;
            let args = &args;
            let pending = threads.spawn(move || {
                state.run_media(command, args, |_, payload| {
                    ready.send(payload["generation"].as_u64().unwrap())?;
                    paused.recv_timeout(Duration::from_secs(5))?;
                    Ok(Value::Null)
                })
            });
            let generation = waiting.recv_timeout(Duration::from_secs(5))?;
            assert!(state.client.try_lock().is_ok());
            state.run_media("media_clear_share_cache", &json!({}), |method, payload| {
                assert_eq!(method, "clearShareCache");
                assert_eq!(payload["generation"], generation + 1);
                Ok(Value::Null)
            })?;
            assert!(
                state
                    .present_png(generation, || panic!("stale presentation"))
                    .is_err()
            );
            resume.send(())?;
            pending.join().unwrap()?;
            Ok(())
        })?;
        let scoped = json!({"filename":"test.png","base64Png":"iVBORw0KGgo=","bookKey":"ref","scopeKey":"old"});
        assert!(
            state
                .run_media(command, &scoped, |_, _| panic!("inactive account"))
                .is_err()
        );
    }
    Ok(())
}

#[test]
fn api_origin_set_preserves_the_last_valid_mirror_and_resets_to_default() -> Result<()> {
    use ps_api_client::DEFAULT_BASE_URL;
    use remote::{get_api_origin, set_api_origin};

    let temp = tempfile::tempdir()?;
    let c = offline_client(temp.path())?;
    assert_eq!(get_api_origin(&c)?, DEFAULT_BASE_URL);
    let mirror = "https://mirror.example.org";
    assert_eq!(
        set_api_origin(&c, Some("https://mirror.example.org/"))?,
        mirror
    );
    for invalid in [
        "https://",
        "http://mirror.example.org",
        "https://localhost",
        "https://127.0.0.1",
        "https://[::1]",
        "https://10.0.0.1",
        "https://172.16.0.1",
        "https://192.168.1.1",
    ] {
        let error = set_api_origin(&c, Some(invalid)).expect_err(invalid);
        assert_eq!(
            request_error_code("api_origin_set", &error),
            "invalid_base_url"
        );
        assert_eq!(get_api_origin(&c)?, mirror, "{invalid}");
    }
    drop(c);
    let c = offline_client(temp.path())?;
    assert_eq!(get_api_origin(&c)?, mirror);
    assert_eq!(set_api_origin(&c, None)?, DEFAULT_BASE_URL);
    drop(c);
    assert_eq!(
        get_api_origin(&offline_client(temp.path())?)?,
        DEFAULT_BASE_URL
    );
    Ok(())
}

#[test]
fn fonts_list_custom_reopens_all_five_imported_formats_after_restart() -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};

    let temp = tempfile::tempdir()?;
    let mut c = offline_client(temp.path())?;
    let mut imported = Vec::new();
    for (ext, magic, mime) in [
        ("ttf", b"true", "font/ttf"),
        ("otf", b"OTTO", "font/otf"),
        ("woff", b"wOFF", "font/woff"),
        ("woff2", b"wOF2", "font/woff2"),
        ("ttc", b"ttcf", "font/collection"),
    ] {
        let mut bytes = [0_u8; 12];
        bytes[..4].copy_from_slice(magic);
        let filename = format!("{}.{ext}", "字".repeat(80));
        let font = media::fonts(
            &mut c,
            "fonts_import_custom",
            &json!({"filename": filename, "base64Font": STANDARD.encode(bytes)}),
        )?;
        assert_eq!(font["fileName"], format!("{}.{ext}", "字".repeat(72)));
        assert!(font["id"].as_str().is_some_and(|id| !id.is_empty()));
        imported.push((font, mime, bytes));
    }
    drop(c);

    // Reader tokens are transient. Listing must register fresh reader resources.
    let mut c = offline_client(temp.path())?;
    let listing = media::fonts(&mut c, "fonts_list_custom", &json!({}))?;
    let fonts = listing.as_array().expect("font list");
    assert_eq!(fonts.len(), imported.len());
    for (original, mime, bytes) in imported {
        let font = fonts
            .iter()
            .find(|f| f["id"] == original["id"])
            .expect(mime);
        for key in ["fileName", "name", "family", "bytes"] {
            assert_eq!(font[key], original[key], "{mime} {key}");
        }
        let resource = c.host.handle(font["url"].as_str().expect(mime))?.body;
        assert_eq!(resource.mime, mime);
        assert_eq!(resource.bytes, bytes, "{mime}");
    }
    Ok(())
}

#[test]
fn export_cover_rejects_untrusted_overrides_and_invalid_requests() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let client = offline_client(temp.path())?;
    let p = &client.personal;
    p.db.execute_batch(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
         VALUES('b','local','b','B','TXT',0);
         INSERT INTO cover_variants VALUES('b',240,240,'covers/book.png');",
    )?;
    std::fs::write(
        p.dir.join("covers/book.png"),
        include_bytes!("../icons/32x32.png"),
    )?;
    let asset = client.export_cover("b", &json!("excerpt"))?;
    assert_eq!(asset["mime"], "image/png");
    assert_eq!(asset["width"], 32);
    assert_eq!(client.export_cover("b", &json!("bookplate"))?, asset);
    assert!(client.export_cover("absent", &json!("excerpt")).is_err());
    assert!(client.export_cover("b", &json!("other")).is_err());
    for url in [
        "data:image/svg+xml;base64,PHN2Zy8+",
        "data:image/png;base64,PHN2Zy8+",
        "https://example.org/img.png",
    ] {
        crate::commands::set(p, "cover:b", &json!(url))?;
        assert!(client.export_cover("b", &json!("excerpt")).is_err());
    }
    Ok(())
}

#[test]
fn shelf_rolls_back_only_new_covers() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut c = offline_client(temp.path())?;
    let path = c.personal.dir.join("covers/test.png");
    std::fs::write(path, include_bytes!("../icons/32x32.png"))?;
    for id in ["old", "new"] {
        c.personal.db.execute("INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,cover_asset_id)
            VALUES(?1,'local',?1,?1,'TXT',0,'asset')",[id])?;
        c.personal.db.execute(
            "INSERT INTO cover_variants VALUES(?,240,240,'covers/test.png')",
            [id],
        )?;
    }
    let old = c.shelf(Some(&["old".into()]))?[0]["coverUrl"].clone();
    let other = ps_db::Partition::open(&temp.path().join("other"), "acct:other")?;
    prepare(&other)?;
    other.db.execute_batch("DROP TABLE local_books;")?;
    c.account = Some(other);
    assert!(c.shelf(None).is_err());
    assert_eq!(c.sessions.len(), 1);
    assert_eq!(c.host.session_count(), 1);
    assert!(c.host.handle(old.as_str().unwrap()).is_ok());
    c.account = None;
    let retry = c.shelf(None)?;
    assert_eq!(c.shelf(None)?, retry);
    assert_eq!(c.host.session_count(), 2);
    c.close_book("new");
    assert_eq!(c.host.session_count(), 1);
    assert!(c.host.handle(old.as_str().unwrap()).is_ok());
    Ok(())
}

#[test]
fn toc_counts_are_exact_and_invalidate_for_local_and_external_edits() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut c = offline_client(temp.path())?;
    c.personal.db.execute_batch(
        r#"INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
        VALUES('book','local','book','book','TXT',0);
        INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,html,paragraphs_json)
        VALUES ('a','book',0,'chapter','a',0,'x','["甲𠀀","ab"]'),
               ('b','book',1,'chapter','b',1,'测试','[]'),
               ('c','book',2,'chapter','c',2,'字𠀀','bad'),
               ('d','book',3,'chapter','d',3,'字',NULL),
               ('e','book',4,'comic_page','e',4,'字','["abc"]')"#,
    )?;
    let mut counts = || -> Result<Vec<u64>> {
        Ok(c.load_window("book", &json!({"mode":"contents"}))?["toc"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["wordCount"].as_u64().unwrap())
            .collect())
    };
    assert_eq!(counts()?, [4, 0, 2, 1, 0]);
    assert_eq!(counts()?, [4, 0, 2, 1, 0]);
    c.personal.db.execute(
        "UPDATE spine_items SET paragraphs_json='[]' WHERE id='a'",
        [],
    )?;
    assert_eq!(
        c.load_window("book", &json!({"mode":"contents"}))?["toc"][0]["wordCount"],
        0
    );
    let worker = ps_db::Partition::attach(&c.personal.dir, "device")?;
    worker
        .db
        .execute("UPDATE spine_items SET html='abc' WHERE id='d'", [])?;
    assert_eq!(
        c.load_window("book", &json!({"mode":"contents"}))?["toc"][3]["wordCount"],
        3
    );
    Ok(())
}

#[test]
fn shelf_and_reader_round_trip_without_paths() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let mut c = offline_client(temp.path())?;
    assert_eq!(c.shelf(None)?, json!([]));
    let font = media::fonts(
        &mut c,
        "fonts_import_custom",
        &json!({"filename":"../paper.ttf","base64Font":"AAEAAAAAAAAAAAAA"}),
    )?;
    assert_eq!(font["fileName"], "paper.ttf");
    let url = font["url"].as_str().unwrap();
    assert_eq!(c.host.handle(url)?.body.mime, "font/ttf");
    assert_eq!(
        media::fonts(&mut c, "fonts_list_custom", &json!({}))?[0],
        font
    );
    media::fonts(&mut c, "fonts_remove_custom", &json!({"id":font["id"]}))?;
    assert!(c.host.handle(url).is_err());
    assert_eq!(
        media::fonts(&mut c, "fonts_list_custom", &json!({}))?,
        json!([])
    );
    assert_eq!(
        reader::execute(&c, "reader_list_marks", &json!({}))?,
        json!([])
    );
    let path = c.root.join("sample.txt");
    std::fs::write(&path, "Chapter 1\nReading before dawn.\n")?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Link)?;
    let shelf = c.shelf(None)?;
    assert!(
        !shelf
            .to_string()
            .contains(&c.root.file_name().unwrap().to_string_lossy().to_string())
    );
    assert_eq!(shelf[0]["id"], book);
    let hit = reader::execute(
        &c,
        "reader_search_fts",
        &json!({"query":"before","bookId":book}),
    )?;
    assert_eq!(hit[0]["chapterIndex"], 0);
    let input = json!({"bookId":book,"chapterIndex":0,"chapterKey":"ch-0","chapterTitle":"one","excerpt":"Reading","elapsedSeconds":330,"completedChapterKey":"ch-0"});
    reader::execute(&c, "reader_save_progress", &json!({"params":input}))?;
    let exact = json!({"bookId":book,"chapterIndex":0,"chapterKey":"ch-0","chapterTitle":"Chapter 1","paragraphIndex":1,"offsetUtf16":8,"excerpt":"before dawn.","progressPercent":42.5});
    reader::execute(&c, "reader_save_progress", &json!({"params":exact}))?;
    let current = &c.shelf(Some(std::slice::from_ref(&book)))?[0]["currentLocator"];
    assert_eq!(current["paragraphIndex"], 1);
    assert_eq!(current["offsetUtf16"], 8);
    let bm = json!({"input":input});
    assert_eq!(reader::execute(&c, "reader_toggle_bookmark", &bm)?, true);
    let bookmarks = reader::execute(&c, "reader_list_bookmarks", &json!({"bookId":book}))?;
    assert_eq!(bookmarks[0]["excerpt"], "Reading");
    let mark = json!({"id":"m","bookId":book,"note":"mine","exact":"Reading","anchorState":"attached","visibility":"private_self","chapterIndex":0,"paragraphIndex":1,"startUtf16":2,"endUtf16":9});
    let saved = reader::execute(&c, "reader_upsert_mark", &json!({"mark":mark}))?;
    assert_eq!(saved["anchorState"], "attached");
    assert_eq!(saved["startUtf16"], 2);
    let multi = json!({"id":"span","bookId":book,"note":"","exact":"1\nReading","anchorState":"attached","visibility":"private_self","chapterKey":"ch-0","chapterIndex":0,"paragraphIndex":0,"startUtf16":8,"endUtf16":9,"spans":[{"paragraphIndex":0,"startUtf16":8,"endUtf16":9},{"paragraphIndex":1,"startUtf16":0,"endUtf16":7}]});
    reader::execute(&c, "reader_upsert_mark", &json!({"mark":multi}))?;
    let saved = reader::execute(&c, "reader_list_marks", &json!({"bookId":book}))?;
    let span = saved
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "span")
        .unwrap();
    assert_eq!(span["spans"], multi["spans"]);
    assert_eq!(span["exact"], "1\nReading");
    reader::execute(
        &c,
        "reader_delete_mark",
        &json!({"markId":"span","partition":"personal"}),
    )?;
    let view = c.reload_txt(&json!({"bookId":book,"encoding":"auto"}), |uri| {
        Ok(std::fs::File::open(uri)?)
    })?;
    assert_eq!(
        view["chapters"][0]["paragraphs"][1]["text"],
        "Reading before dawn."
    );
    assert_eq!(view["marks"][0]["startUtf16"], 0);
    assert_eq!(view["marks"][0]["suffix"], " before dawn.");
    assert_eq!(view["marks"][0]["note"], "mine");
    assert_eq!(view["bookmarks"][0]["id"], bookmarks[0]["id"]);
    assert_eq!(view["bookmarks"][0]["excerpt"], "Reading");
    assert_eq!(view["bookmarks"][0]["chapterTitle"], "Chapter 1");
    assert_eq!(reader::execute(&c, "reader_toggle_bookmark", &bm)?, false);
    assert_eq!(c.shelf(None)?[0]["completedChapterKeys"], json!(["ch-0"]));
    let bm = json!({"input":exact});
    let list_bookmarks = || reader::execute(&c, "reader_list_bookmarks", &json!({"bookId":book}));
    assert_eq!(reader::execute(&c, "reader_toggle_bookmark", &bm)?, true);
    let list = list_bookmarks()?;
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["paragraphIndex"], 1);
    assert_eq!(list[0]["startUtf16"], 8);
    assert_eq!(reader::execute(&c, "reader_toggle_bookmark", &bm)?, true);
    assert_eq!(list_bookmarks()?, list);

    let mut sibling = bm;
    sibling["input"]["paragraphIndex"] = json!(0);
    sibling["input"]["offsetUtf16"] = json!(0);
    sibling["input"]["excerpt"] = json!("Chapter 1");
    assert_eq!(
        reader::execute(&c, "reader_toggle_bookmark", &sibling)?,
        true
    );
    let both = list_bookmarks()?;
    let items = both.as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items.contains(&list[0]));
    let other = items
        .iter()
        .find(|item| item["paragraphIndex"] == 0)
        .unwrap();
    assert_ne!(other["id"], list[0]["id"]);
    assert_eq!(other["chapterIndex"], list[0]["chapterIndex"]);
    assert_eq!(other["chapterKey"], list[0]["chapterKey"]);
    assert_eq!(other["startUtf16"], 0);

    // A stale position points at the sibling. Only the explicit ID may select a row.
    let mut remove = sibling;
    remove["input"]["bookmarkId"] = json!("missing");
    assert_eq!(
        reader::execute(&c, "reader_toggle_bookmark", &remove)?,
        false
    );
    assert_eq!(list_bookmarks()?, both);
    remove["input"]["bookmarkId"] = list[0]["id"].clone();
    assert_eq!(
        reader::execute(&c, "reader_toggle_bookmark", &remove)?,
        false
    );
    assert_eq!(list_bookmarks()?, json!([other]));

    // Inject a late failure after updating the current position.
    let before = c.shelf(None)?[0]["currentLocator"].clone();
    c.personal.db.execute_batch("CREATE TEMP TRIGGER refuse_time BEFORE INSERT ON reading_sessions BEGIN SELECT RAISE(ABORT,'time unavailable'); END;")?;
    assert!(reader::execute(&c, "reader_save_progress", &json!({"params":input})).is_err());
    assert_eq!(c.shelf(None)?[0]["currentLocator"], before);
    assert!(!view.to_string().contains("sample.txt"));
    let stats = reader::execute(&c, "stats_get_summary", &json!({}))?;
    assert_eq!(stats["totalMinutes"], 5);
    assert_eq!(stats["notesCount"], 1);
    assert_eq!(
        reader::execute(&c, "storage_clear_cache", &json!({}))?["localBooksBytes"],
        0
    );
    c.personal.delete_book(&book)?;
    assert!(path.is_file());
    assert!(c.part(&book).is_err());
    Ok(())
}

#[test]
fn native_backup_import_counts_new_rows_and_replays_cleanly() -> Result<()> {
    use std::io::{Cursor, Write};
    let root = tempfile::tempdir()?;
    let mut src = ps_db::Partition::open(&root.path().join("src"), "device")?;
    let file = root.path().join("first.txt");
    std::fs::write(&file, b"First chapter\nBody")?;
    let book = ps_importer::import(&mut src, &file, ps_importer::Mode::Copy)?;
    src.save_group("g", "Shelf", 0)?;
    src.membership("g", &book, true)?;
    src.db.execute(
        "INSERT INTO marks(id,book_id,kind,note,updated_at) VALUES('m',?,'note','hello',1)",
        [&book],
    )?;
    let mut data = Vec::new();
    ps_sync_byos::Journal::open(&src.db)?.export(&mut data, &[&file])?;
    let mut dst = ps_db::Partition::open(&root.path().join("dst"), "device")?;
    assert!(sync::restore_backup(&mut dst, &data[..data.len() - 1]).is_err());
    assert!(dst.books()?.is_empty());
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("backup.psbak", zip::write::SimpleFileOptions::default())?;
    zip.write_all(&data)?;
    let archive = zip.finish()?.into_inner();
    assert_eq!(
        sync::restore_backup(&mut dst, archive.as_slice())?,
        json!({"restored":true,"booksRestored":1,"marksRestored":1,"groupsRestored":1})
    );
    let books = dst.books()?;
    assert!(books[0].offline_ready);
    assert_eq!(books[0].group_ids, ["g"]);
    assert_eq!(
        sync::restore_backup(&mut dst, data.as_slice())?,
        json!({"restored":true,"booksRestored":0,"marksRestored":0,"groupsRestored":0})
    );
    let mut account = ps_db::Partition::open(&root.path().join("acct"), "acct:user")?;
    assert!(sync::restore_backup(&mut account, data.as_slice()).is_err());
    Ok(())
}

#[test]
fn lazy_resources_follow_the_same_revocation_boundary() -> Result<()> {
    use ps_reader_host::{Loader, Resource};
    let host = ReaderHost::default();
    let page: Loader = Box::new(|| {
        Ok(Resource {
            mime: "image/png".into(),
            bytes: vec![1],
        })
    });
    let token = host.open_pages(
        "ref",
        std::collections::HashMap::from([("page".into(), page)]),
    )?;
    let url = format!("http://psreader.localhost/v3/{token}/page");
    assert!(
        host.handle(&url)?.headers[0]
            .1
            .contains("script-src 'none'")
    );
    host.revoke_book_immediately("ref");
    assert!(host.handle(&url).is_err());
    Ok(())
}

#[cfg(desktop)]
#[test]
fn windows_send_only_requested_text_and_keep_concurrent_images_live() -> Result<()> {
    use std::io::Write;
    let temp = tempfile::tempdir()?;
    let root = temp.path().to_owned();
    let personal = ps_db::Partition::open(&root.join("personal"), "device")?;
    prepare(&personal)?;
    let mut c = Client {
        root,
        personal,
        account: None,
        vault: ps_keystore::native::SystemStore,
        host: Arc::default(),
        sessions: Default::default(),
        reconciler: Default::default(),
        epoch: Arc::default(),
        verified: false,
    };
    let path = c.root.join("book.txt");
    let data = (1..=1000)
        .map(|i| format!("第{i}章 章节{i}\n第{i}段内容。{}\n", "窗前灯影".repeat(50)))
        .collect::<String>();
    std::fs::write(&path, data)?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    let contents = c.load_window(&book, &json!({"mode":"contents"}))?;
    let toc = contents["toc"].as_array().unwrap();
    assert_eq!(toc.len(), 1000);
    assert!(
        toc.iter()
            .all(|ch| ch["wordCount"].as_u64().unwrap() >= 200)
    );
    assert!(contents.get("chapters").is_none() && !contents.to_string().contains("窗前灯影"));
    let start = c.load_window(
        &book,
        &json!({"mode":"open","chapterIndex":2,"chapterKey":toc[720]["key"]}),
    )?;
    assert_eq!(start["chapters"].as_array().unwrap().len(), 1);
    assert_eq!(start["chapters"][0]["index"], 720);
    assert!(
        start["chapters"][0]["html"]
            .as_str()
            .unwrap()
            .contains("第721段")
    );
    assert!(start.get("windowId").is_none());
    assert!(
        c.load_window(&book, &json!({"mode":"chapter","chapterIndex":2000}))
            .is_err()
    );
    let next = c.load_window(&book, &json!({"mode":"chapter","chapterIndex":346}))?;
    assert!(next.get("toc").is_none());
    assert_eq!(next["chapters"][0]["index"], 346);
    let cbz = c.root.join("comic.cbz");
    let mut archive = zip::ZipWriter::new(std::fs::File::create(&cbz)?);
    for name in ["1.png", "2.png"] {
        archive.start_file(name, zip::write::SimpleFileOptions::default())?;
        archive.write_all(include_bytes!("../icons/32x32.png"))?;
    }
    archive.finish()?;
    let comic = ps_importer::import(&mut c.personal, &cbz, ps_importer::Mode::Copy)?;
    let a = c.load_window(&comic, &json!({"mode":"open","chapterIndex":1}))?;
    let b = c.load_window(&comic, &json!({"mode":"chapter","chapterIndex":1}))?;
    assert_eq!(a["chapters"].as_array().unwrap().len(), 2);
    let token = a["windowId"].as_str().unwrap();
    let first = a["chapters"][0]["imageUrl"].as_str().unwrap();
    let second = b["chapters"][0]["imageUrl"].as_str().unwrap();
    c.release_window(&book, token);
    assert!(c.host.handle(first).is_ok());
    c.release_window(&comic, token);
    assert!(c.host.handle(first).is_err());
    assert!(c.host.handle(second).is_ok());
    c.close_book(&comic);
    assert!(c.host.handle(second).is_err() && c.sessions.is_empty());
    Ok(())
}

#[test]
fn shelf_removal_restores_by_identity_and_queues_cloud_delete_atomically() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut client = offline_client(root.path())?;
    let p = &mut client.personal;
    let path = root.path().join("test.txt");
    std::fs::write(&path, "A line from a book")?;
    let id = ps_importer::import(p, &path, ps_importer::Mode::Copy)?;
    p.db.execute("INSERT INTO marks(id,book_id,kind,quote,locator_json,updated_at) VALUES('plain',?1,'highlight','line','{}',1)",[&id])?;
    p.db.execute(
        "INSERT INTO bookmarks VALUES('bm',?,0,'a','chapter','line',1)",
        [&id],
    )?;
    p.db.execute("INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book',?,'bookmark.locator:bm','42')",[&id])?;
    p.db.execute(
        "INSERT INTO reading_progress(book_id,updated_at,furthest_offset) VALUES(?,1,42)",
        [&id],
    )?;
    assert!(
        p.stage_remove_with_options(&[&id], ps_db::RemoveMode::RemoveEntry, false, true)
            .is_err()
    );
    assert_eq!(p.books()?.len(), 1);
    crate::commands::set(p, "byos_originals_destination", &json!("dest"))?;
    p.db.execute_batch("CREATE TEMP TRIGGER ensure_intent BEFORE INSERT ON preferences WHEN NEW.key='shelf.removed' AND NOT EXISTS(SELECT 1 FROM client_settings WHERE key GLOB 'byos_delete:dest:*' AND json_extract(value,'$.Pending.identity') IS NOT NULL) BEGIN SELECT RAISE(ABORT,'missing intent'); END;")?;
    p.stage_remove_with_options(&[&id], ps_db::RemoveMode::RemoveEntry, false, true)?;
    p.flush_purge_for_book(&id)?;
    assert!(p.db.query_row(
        "SELECT book_id IS NULL AND quote='line' FROM marks WHERE id='plain'",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    let book = ps_importer::import(p, &path, ps_importer::Mode::Copy)?;
    assert!(p.db.query_row("SELECT EXISTS(SELECT 1 FROM marks WHERE id='plain' AND book_id=?1 AND locator_json='{}')
        AND EXISTS(SELECT 1 FROM bookmarks WHERE id='bm' AND book_id=?1)
        AND EXISTS(SELECT 1 FROM preferences WHERE target_id=?1 AND key='bookmark.locator:bm' AND value_json='42')
        AND EXISTS(SELECT 1 FROM reading_progress WHERE book_id=?1 AND furthest_offset=42)",[&book],|r|r.get::<_,bool>(0))?);
    p.stage_remove_with_options(&[&book], ps_db::RemoveMode::RemoveEntry, true, false)?;
    p.flush_purge_for_book(&book)?;
    ps_importer::import(p, &path, ps_importer::Mode::Copy)?;
    assert!(p.db.query_row("SELECT NOT EXISTS(SELECT 1 FROM marks) AND NOT EXISTS(SELECT 1 FROM bookmarks) AND NOT EXISTS(SELECT 1 FROM reading_progress)",[],|r|r.get::<_,bool>(0))?);
    Ok(())
}

#[test]
fn disk_usage_counts_real_files_and_only_cleans_rebuildable_data() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = offline_client(root.path())?;
    let path = root.path().join("source.txt");
    std::fs::write(&path, "123456789")?;
    let id = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    let dir = &c.personal.dir;
    for name in ["net-cache", "fonts", "updates", "tmp", "transfers/a/b"] {
        std::fs::create_dir_all(dir.join(name))?;
    }
    for name in [
        "net-cache/a",
        "fonts/face.ttf",
        "tmp/fresh",
        "updates/old.exe",
        "transfers/a/b/original.part",
    ] {
        std::fs::write(dir.join(name), b"abc")?;
    }
    c.personal.db.execute(
        "UPDATE local_books SET file_size_bytes=99 WHERE id=?",
        [&id],
    )?;
    let stale_manifest = dir.join("transfers/a/b/manifest.json");
    std::fs::write(&stale_manifest, b"{}")?;
    std::fs::File::options()
        .write(true)
        .open(&stale_manifest)?
        .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(8 * 86400))?;
    let usage = reader::execute(&c, "storage_get_usage", &json!({}))?;
    assert_eq!(usage["localBooksBytes"], 9);
    assert_eq!(usage["safeCleanableBytes"], 6);
    let after = reader::execute(
        &c,
        "storage_clear_cache",
        &json!({"clearIncompleteTransfers":true}),
    )?;
    assert_eq!(after["freedBytes"], 6);
    assert_eq!(after["importedFontsBytes"], 3);
    assert_eq!(after["incompleteTransfersBytes"], 5);
    assert!(stale_manifest.exists());
    assert_eq!(after["localBooksBytes"], 9);
    c.personal.db.execute(
        "UPDATE local_books SET local_file_released=1 WHERE id=?",
        [id],
    )?;
    assert_eq!(
        reader::execute(&c, "storage_get_usage", &json!({}))?["localBooksBytes"],
        0
    );
    assert!(path.is_file());
    Ok(())
}

#[test]
fn note_exports_recheck_ownership_permissions_and_public_budget() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = offline_client(root.path())?;
    c.personal.db.execute_batch("INSERT INTO marks(id,kind,note,updated_at,owned) VALUES('mine','note','original',0,1),('theirs','note','other',0,0)")?;
    let mut args = json!({"records":[{"scopeKey":"device","id":"mine","note":"forged"}]});
    assert_eq!(native::notes_snapshot(&c, &args)?[0]["note"], "original");
    args["public"] = json!(true);
    assert!(native::notes_snapshot(&c, &args).is_err());
    args["public"] = json!(false);
    args["records"][0]["id"] = json!("theirs");
    assert!(native::notes_snapshot(&c, &args).is_err());
    let account = ps_db::Partition::open(&root.path().join("acct"), "acct:user")?;
    prepare(&account)?;
    crate::commands::set(
        &account,
        "session",
        &json!({"authenticated":true,"accountScope":"user"}),
    )?;
    account.db.execute_batch("INSERT INTO local_books(id,remote_ref,source_kind,stable_identity,title,format,created_at,enrolled,status) VALUES('b','ref','reading_book','reading:b','book','TXT',1,1,'concluded');
        INSERT INTO marks(id,book_id,kind,note,quote,visibility,updated_at) VALUES('mark','b','note','text','ok','public',1)")?;
    c.account = Some(account);
    let args = json!({"records":[{"id":"mark","scopeKey":"user"}],"fields":["quote"]});
    assert_eq!(native::notes_snapshot(&c, &args)?[0]["quote"], "ok");
    let p = c.account.as_ref().unwrap();
    p.db.execute("UPDATE marks SET quote=?", ["字".repeat(1001)])?;
    assert!(native::notes_snapshot(&c, &args).is_err());
    p.db.execute("UPDATE marks SET quote=?", ["𠀀".repeat(500)])?;
    assert!(native::notes_snapshot(&c, &args).is_ok());
    p.db.execute("UPDATE marks SET quote=quote||'x'", [])?;
    assert!(native::notes_snapshot(&c, &args).is_err());
    p.db.execute(
        r#"UPDATE marks SET quote='short',locator_json='{"publicationStatus":"unpublished"}'"#,
        [],
    )?;
    let mut unpublished = json!({"records":args["records"]});
    assert_eq!(
        native::notes_snapshot(&c, &unpublished)?[0]["visibility"],
        "private_self"
    );
    unpublished["public"] = json!(true);
    assert!(native::notes_snapshot(&c, &unpublished).is_err());
    p.record_denied_book("ref", None, "taken_down")?;
    assert!(native::notes_snapshot(&c, &args).is_err());
    Ok(())
}
