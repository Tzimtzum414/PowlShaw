//! Serialize local client state, not the time spent waiting on remote services,
//! system dialogs or file scans. Each worker uses its own WAL connection.
use crate::{State, commands::Client, library_ops, native, remote, sync};
use anyhow::{Context, Result, ensure};
use ps_db::Partition;
use serde_json::Value;
use std::{
    io,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

pub fn fits_request(value: &Value, limit: usize) -> bool {
    struct Budget(usize);
    impl io::Write for Budget {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0 = self
                .0
                .checked_sub(buf.len())
                .ok_or_else(|| io::Error::other("request too large"))?;
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(Budget(limit), value).is_ok()
}

fn connect(p: &Partition) -> Result<Partition> {
    Partition::attach(&p.dir, &p.scope)
}
impl Client {
    pub(crate) fn worker(&self, account: bool) -> Result<Self> {
        Ok(Self {
            root: self.root.clone(),
            personal: connect(&self.personal)?,
            account: if account {
                self.account.as_ref().map(connect).transpose()?
            } else {
                None
            },
            vault: self.vault.clone(),
            host: self.host.clone(),
            sessions: crate::commands::Sessions {
                fonts: self.sessions.fonts.clone(),
                ..Default::default()
            },
            reconciler: self.reconciler.clone(),
            epoch: self.epoch.clone(),
            verified: false,
        })
    }
}

#[derive(Debug, PartialEq)]
enum Lane {
    Fonts,
    CustomFonts,
    Media,
    Library,
    Remove,
    Sync,
    Personal,
    Maintenance,
    Remote,
    Local,
}

// These commands need the device partition and lock configuration, but never
// need to restore an account or wait for its startup work.
fn personal_only(name: &str) -> bool {
    matches!(
        name,
        "applock_get_config"
            | "applock_verify_pin"
            | "applock_save_config"
            | "applock_set_state"
            | "byos_gdrive_cancel_auth"
            | "byos_onedrive_auth_cancel"
            | "byos_network_changed"
            | "byos_diagnose_network"
            | "byos_detect_local_proxies"
            | "byos_cloud_quota"
            | "byos_get_network_prefs"
            | "byos_save_network_prefs"
            | "library_fts_status"
            | "byos_gdrive_take_pending_callback"
            | "byos_test_connection"
            | "byos_list_history"
            | "byos_clear_history"
            | "app_get_update_prefs"
            | "app_save_update_prefs"
            | "app_download_update"
            | "app_install_update"
            | "app_set_foreground_state"
            | "fonts_list_system"
            | "fonts_list_custom"
            | "fonts_remove_custom"
            | "fonts_remove_custom_batch"
            | "fonts_import_custom"
            | "fonts_import_picker"
            | "fonts_import_from_path"
            | "fonts_import_chunk"
            | "api_origin_get"
            | "api_origin_set"
            | "api_origin_probe"
            | "storage_get_locations"
            | "storage_pick_location"
            | "storage_open_location"
            | "translation_get_settings"
            | "translation_save_settings"
            | "translation_test"
            | "translation_list_models"
            | "translation_delete_profile"
            | "dictionary_list"
            | "dictionary_import"
            | "dictionary_configure"
            | "dictionary_remove"
            | "dictionary_lookup"
    )
}

fn lane(name: &str) -> Lane {
    match name {
        "fonts_list_system" => Lane::Fonts,
        "fonts_list_custom"
        | "fonts_remove_custom"
        | "fonts_remove_custom_batch"
        | "fonts_import_custom"
        | "fonts_import_picker"
        | "fonts_import_from_path"
        | "fonts_import_chunk" => Lane::CustomFonts,
        "media_share_png" | "media_copy_png" | "media_clear_share_cache" => Lane::Media,
        "library_remove_books" => Lane::Remove,
        "library_import_picker"
        | "library_scan_folder_preview"
        | "library_commit_folder_scan"
        | "library_import_paths"
        | "reading_submit_pick_file"
        | "library_import_folder"
        | "library_import_dropped"
        | "library_add_watch_root"
        | "library_relink_file"
        | "library_remove_watch_root"
        | "reader_system_lookup"
        | "media_save_png"
        | "notes_export_markdown"
        | "library_import_bytes"
        | "app_open_external_url" => Lane::Library,
        "api_origin_get"
        | "api_origin_set"
        | "api_origin_probe"
        | "app_download_update"
        | "app_install_update"
        | "storage_get_locations"
        | "storage_pick_location"
        | "storage_open_location"
        | "translation_get_settings"
        | "translation_save_settings"
        | "translation_test"
        | "translation_list_models"
        | "translation_delete_profile"
        | "dictionary_list"
        | "dictionary_import"
        | "dictionary_configure"
        | "dictionary_remove"
        | "dictionary_lookup" => Lane::Personal,
        "storage_get_usage"
        | "storage_clear_cache"
        | "stats_get_summary"
        | "storage_compact"
        | "storage_get_book_usage"
        | "storage_release_book_cache"
        | "library_export_book"
        | "reader_get_images"
        | "reader_save_image"
        | "reader_upgrade_epub"
        | "translation_start"
        | "translation_clear_cache" => Lane::Maintenance,
        "auth_logout" | "auth_get_cached_session" | "reading_get_download_states" => Lane::Local,
        "app_check_update" | "export_notes_snapshot" => Lane::Remote,
        "backup_export_local" | "backup_import_local" => Lane::Sync,
        "byos_network_changed"
        | "byos_diagnose_network"
        | "byos_detect_local_proxies"
        | "byos_cloud_quota" => Lane::Personal,
        "byos_get_status"
        | "byos_get_network_prefs"
        | "byos_save_network_prefs"
        | "library_fts_status"
        | "byos_list_history"
        | "byos_clear_history"
        | "app_get_update_prefs"
        | "app_save_update_prefs"
        | "app_set_foreground_state" => Lane::Local,
        n if n.starts_with("byos_") => Lane::Sync,
        n if matches!(
            n.split('_').next(),
            Some("auth" | "profile" | "reading" | "circle" | "powlshaw" | "inbox" | "askbox")
        ) =>
        {
            Lane::Remote
        }
        _ => Lane::Local,
    }
}

fn lane_for(name: &str, args: &Value) -> Lane {
    if name == "reading_get_download_states"
        || (args["cacheOnly"] == true
            && matches!(
                name,
                "reading_list_lobby"
                    | "powlshaw_list_bulletins"
                    | "powlshaw_list_salon"
                    | "powlshaw_list_library_works"
            ))
    {
        Lane::Local
    } else {
        lane(name)
    }
}

impl State {
    pub fn local<T>(&self, f: impl FnOnce(&mut Client) -> Result<T>) -> Result<T> {
        let mut guard = self.client.lock().map_err(|_| anyhow::anyhow!("locked"))?;
        f(guard.as_mut().context("client unavailable")?)
    }

    pub fn active<T>(
        &self,
        session: &remote::SharedAccess,
        f: impl FnOnce(&mut Client) -> Result<T>,
    ) -> Result<T> {
        self.local(|c| {
            ensure!(Arc::ptr_eq(session, &c.reconciler), "session changed");
            f(c)
        })
    }

    fn ensure_personal(&self, app: &AppHandle) -> Result<()> {
        if self.client.lock().unwrap().is_some() {
            return Ok(());
        }
        let _startup = self.startup.lock().unwrap();
        if self.client.lock().unwrap().is_none() {
            let mut client = Client::open_personal(app, self.host.clone())?;
            client.sessions.fonts = self.fonts.clone();
            let mut guard = self.client.lock().unwrap();
            *guard = Some(client);
            *self.personal_only.lock().unwrap() = true;
        }
        Ok(())
    }

    fn install_privacy(&self, config: &Value) {
        let mut access = self.privacy.lock().unwrap();
        if !access.initialized() {
            access.configure(config, true);
        }
    }

    pub(super) fn receive_applock_state(
        &self,
        event: &str,
        at: std::time::Instant,
    ) -> std::result::Result<crate::privacy::Receipt, &'static str> {
        self.privacy
            .lock()
            .map_err(|_| "app_locked")?
            .receive(event, at)
            .map_err(|_| "invalid_input")
    }

    pub(super) fn init_privacy(&self, app: &AppHandle) -> Result<()> {
        if self.privacy.lock().unwrap().initialized() {
            return Ok(());
        }
        let _init = self.privacy_init.lock().unwrap();
        if !self.privacy.lock().unwrap().initialized() {
            self.ensure_personal(app)?;
            let config = self.local(|c| crate::commands::get(&c.personal, "lock", Value::Null))?;
            self.install_privacy(&config);
            library_ops::ensure_background_workers(app);
        }
        Ok(())
    }

    fn promote(&self, open: impl FnOnce() -> Result<Client>) -> Result<bool> {
        let _startup = self.startup.lock().unwrap();
        if self.client.lock().unwrap().is_some() && !*self.personal_only.lock().unwrap() {
            return Ok(false);
        }
        // Opening the account is fallible. Keep the device client usable until
        // a complete replacement exists, including throughout vault access.
        let mut candidate = open()?;
        candidate.sessions.fonts = self.fonts.clone();
        let old = {
            let mut guard = self.client.lock().unwrap();
            *self.personal_only.lock().unwrap() = false;
            guard.replace(candidate)
        };
        if let Some(old) = old {
            old.host
                .close_many(old.sessions.values().map(String::as_str));
        }
        Ok(true)
    }

    fn init(&self, app: &AppHandle) -> Result<()> {
        // Setup/focus may arrive before the first IPC. Publish the personal
        // client first, so lock IPC never queues behind account promotion.
        self.init_privacy(app)?;
        if self.promote(|| self.personal_worker()?.restore_account(app))? {
            library_ops::ensure_background_workers(app);
        }
        Ok(())
    }

    // Capture only owned inputs under client. Opening a WAL connection, the
    // picker and account restoration happen after the guard is released.
    fn personal_worker(&self) -> Result<Client> {
        let (root, dir, vault) =
            self.local(|c| Ok((c.root.clone(), c.personal.dir.clone(), c.vault.clone())))?;
        Ok(Client {
            root,
            vault,
            personal: Partition::attach(&dir, "device")?,
            account: None,
            host: self.host.clone(),
            sessions: crate::commands::Sessions {
                fonts: self.fonts.clone(),
                ..Default::default()
            },
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: false,
        })
    }

    pub fn run_remote<T>(&self, f: impl FnOnce(&mut Client) -> Result<T>) -> Result<T> {
        let mut worker = self.local(|c| c.worker(true))?;
        f(&mut worker)
    }

    fn oauth_command(&self, name: &str, args: &Value, app: &AppHandle) -> Result<Value> {
        // Access::begin has already admitted this request. Keep cancellation and
        // callback delivery independent from the foreground client and its lanes.
        let generation = self.drive_auth.before_lock(name, args)?;
        self.ensure_personal(app)?;
        self.local(|client| {
            if let Some(generation) = generation {
                self.drive_auth.check(generation)?;
            }
            let mut result = sync::execute(client, name, args, app)?;
            if name == "byos_gdrive_take_pending_callback"
                && let Some(metadata) = native::pending_oauth_metadata(&client.personal)?
                && let (Some(result), Some(metadata)) =
                    (result.as_object_mut(), metadata.as_object())
            {
                for (key, value) in metadata {
                    result.insert(key.clone(), value.clone());
                }
            }
            Ok(result)
        })
    }

    pub fn execute(&self, name: &str, args: &Value, app: &AppHandle) -> Result<Value> {
        // The first sensitive command must load the lock configuration before
        // Access::begin can admit it. A failed load leaves the barrier closed.
        if personal_only(name) {
            self.init_privacy(app)?;
        } else {
            self.init(app)?;
        }
        let epoch = self.privacy.lock().unwrap().begin(name)?;
        let mut result = self.run_command(name, args, app)?;
        let check = self
            .privacy
            .lock()
            .unwrap()
            .finish(name, epoch, &mut result);
        if check.is_err()
            && name == "reader_load_window"
            && let Some(token) = result["windowId"].as_str()
        {
            self.local(|c| {
                c.release_window(args["bookId"].as_str().unwrap_or_default(), token);
                Ok(())
            })?;
        }
        check?;
        Ok(result)
    }

    pub(crate) fn share_fence(&self) -> &native::ShareFence {
        #[cfg(mobile)]
        return &native::SHARE_FENCE;
        #[cfg(not(mobile))]
        &self.share_fence
    }

    pub(crate) fn invalidate_shares(&self) -> u64 {
        self.share_fence().invalidate()
    }

    pub(crate) fn recheck_png(&self, args: &Value, filename: &str, generation: u64) -> Result<()> {
        self.local(|client| {
            ensure!(generation == self.share_fence().current(), "PNG expired");
            client.prepare_png(args, filename, generation)?;
            Ok(())
        })
    }

    pub(crate) fn run_media(
        &self,
        name: &str,
        args: &Value,
        deliver: impl FnOnce(&str, Value) -> Result<Value>,
    ) -> Result<Value> {
        if name == "media_clear_share_cache" {
            let (book, scope) = crate::commands::share_keys(args)?;
            return deliver(
                "clearShareCache",
                native::clear_payload(book, scope, self.invalidate_shares()),
            );
        }
        // Decode outside the foreground lock. Reject a clear even during decoding.
        let generation = self.share_fence().current();
        let (filename, _) = crate::media::png(
            crate::commands::text(args, "filename")?,
            crate::commands::text(args, "base64Png")?,
        )?;
        let payload = self.local(|client| {
            ensure!(generation == self.share_fence().current(), "PNG expired");
            client.prepare_png(args, &filename, generation)
        })?;
        self.present_png(generation, || {
            deliver(
                if name == "media_share_png" {
                    "sharePng"
                } else {
                    "copyPng"
                },
                payload,
            )
        })
    }

    pub(crate) fn present_png(
        &self,
        generation: u64,
        deliver: impl FnOnce() -> Result<Value>,
    ) -> Result<Value> {
        ensure!(self.share_fence().current() == generation, "PNG expired");
        deliver()
    }

    fn run_command(&self, name: &str, args: &Value, app: &AppHandle) -> Result<Value> {
        if matches!(
            name,
            "byos_gdrive_cancel_auth"
                | "byos_onedrive_auth_cancel"
                | "byos_gdrive_take_pending_callback"
        ) {
            return self.oauth_command(name, args, app);
        }
        if name == "storage_migrate" {
            let ticket_id = crate::commands::text(args, "ticketId")?;
            let mode = crate::commands::text(args, "mode")?;
            return crate::v38_commands::storage_migrate(self, app, ticket_id, mode);
        }
        let generation = self.drive_auth.before_lock(name, args)?;
        match lane_for(name, args) {
            // Enumeration requires the privacy epoch but no database or client lock.
            Lane::Fonts => crate::system_fonts::list(),
            Lane::CustomFonts => self.personal_worker()?.execute(name, args, app),
            Lane::Media => self.run_media(name, args, |method, payload| {
                native::deliver_png(app, method, payload)
            }),
            Lane::Local => self.local(|c| c.execute(name, args, app)),
            Lane::Remove => {
                // Never queue a removal behind a picker. The worker owns both
                // WAL connections before any staging or file operations start.
                let mut worker = self.local(|client| client.worker(true))?;
                library_ops::remove_books(&mut worker, app, args)
            }
            Lane::Personal => {
                // Drop the client lock before probing. This lane also avoids
                // queuing behind a file picker or an ongoing BYOS transfer.
                let mut worker = self.local(|client| client.worker(false))?;
                worker.execute(name, args, app)
            }
            Lane::Maintenance => {
                let mut worker = self.local(|client| {
                    let mut w = client.worker(true)?;
                    if name == "stats_get_summary" {
                        for (k, v) in &client.sessions.resources {
                            if k.starts_with("cover:") {
                                w.sessions.resources.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    Ok(w)
                })?;
                let result = worker.execute(name, args, app);
                if name == "reader_get_images" && !worker.sessions.is_empty() {
                    let _ = self.local(|client| {
                        for (key, token) in worker.sessions.resources {
                            if result.is_err() {
                                client.host.close(&token);
                            } else if let Some(old) = client.sessions.insert(key, token) {
                                client.host.close(&old);
                            }
                        }
                        Ok(())
                    });
                } else if result.is_ok()
                    && matches!(name, "reader_upgrade_epub" | "storage_release_book_cache")
                    && let Some(book_id) = args["bookId"].as_str()
                {
                    let _ = self.local(|client| {
                        client.close_book(book_id);
                        Ok(())
                    });
                }
                result
            }
            Lane::Remote if name == "export_notes_snapshot" => {
                self.run_remote(|worker| worker.execute(name, args, app))
            }
            Lane::Remote => self.run_remote(|worker| remote::execute(worker, name, args, app)),
            lane => {
                let gate = if lane == Lane::Library {
                    &self.imports
                } else {
                    &self.sync
                };
                let _guard = if let Some(control) = ps_sync_byos::current_active_control() {
                    loop {
                        control.check_cancelled()?;
                        match gate.try_lock() {
                            Ok(lock) => break lock,
                            Err(std::sync::TryLockError::WouldBlock) => {
                                ps_sync_byos::sleep_cancellable(
                                    std::time::Duration::from_millis(40),
                                    Some(&control),
                                )?
                            }
                            Err(_) => anyhow::bail!("worker busy"),
                        }
                    }
                } else {
                    gate.lock().map_err(|_| anyhow::anyhow!("worker busy"))?
                };
                let mut worker = self.local(|client| client.worker(false))?;
                let result = if let Some(generation) = generation {
                    self.drive_auth.check(generation)?;
                    if matches!(name, "byos_gdrive_start_auth" | "byos_onedrive_auth_start") {
                        sync::start_auth(
                            &worker,
                            app,
                            generation,
                            if name == "byos_onedrive_auth_start" {
                                "onedrive"
                            } else {
                                "gdrive"
                            },
                            args["customClientId"].as_str(),
                        )
                    } else {
                        worker.execute(name, args, app)
                    }
                } else {
                    worker.execute(name, args, app)
                };
                if worker.sessions.is_empty() {
                    return result;
                }
                // Only the foreground client owns cover tokens after import.
                self.local(|client| {
                    for (key, token) in worker.sessions.resources {
                        if result.is_err() {
                            client.host.close(&token);
                        } else if let Some(old) = client.sessions.insert(key, token) {
                            client.host.close(&old);
                        }
                    }
                    Ok(())
                })?;
                result
            }
        }
    }

    #[cfg(desktop)]
    fn rescan(&self, app: &AppHandle) -> Result<()> {
        use tauri::Emitter;
        let Ok(_guard) = self.imports.try_lock() else {
            return Ok(());
        };
        let roots = self.local(|c| {
            Ok(c.personal
                .db
                .prepare("SELECT uri FROM watch_roots")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })?;
        if !roots.is_empty() {
            let mut personal = self.local(|c| connect(&c.personal))?;
            let mut changed = false;
            for root in roots {
                let path = std::path::Path::new(&root);
                if !path.is_symlink()
                    && path.is_dir()
                    && let Ok(scan) = ps_importer::scan_report(&mut personal, path, true)
                {
                    changed |= scan.changed;
                }
            }
            if changed {
                let _ = app.emit_to("main", "ps-shelf-changed", ());
            }
        }
        Ok(())
    }
}

// Native focus changes include Alt-Tab and dialogs. Visibility IPC handles
// actual resumes independently, including those inside this cooldown.
fn foreground_due(last: &mut Option<Instant>, now: Instant) -> bool {
    if last.is_some_and(|prior| now.duration_since(prior) < Duration::from_secs(60)) {
        return false;
    }
    *last = Some(now);
    true
}

pub fn foreground(app: &AppHandle) {
    use std::sync::atomic::Ordering;
    let state = app.state::<State>();
    if state.refreshing.swap(true, Ordering::AcqRel) {
        return;
    }
    if !foreground_due(&mut state.last_foreground.lock().unwrap(), Instant::now()) {
        state.refreshing.store(false, Ordering::Release);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<State>();
        if state.init(&app).is_err() {
            *state.last_foreground.lock().unwrap() = None;
            state.refreshing.store(false, Ordering::Release);
            return;
        }
        library_ops::ensure_background_workers(&app);
        if let Ok(Some(session)) =
            state.local(|c| Ok(c.account.as_ref().map(|_| c.reconciler.clone())))
        {
            remote::refresh_later(&app, &session, false);
        }
        #[cfg(desktop)]
        let _ = state.rescan(&app);
        state.refreshing.store(false, Ordering::Release);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lock_commands_use_only_the_device_and_preserve_the_barrier() -> Result<()> {
        let mut access = crate::privacy::Access::default();
        for cmd in [
            "applock_get_config",
            "applock_verify_pin",
            "applock_save_config",
            "applock_set_state",
        ] {
            assert!(personal_only(cmd));
            assert_eq!(lane(cmd), Lane::Local);
            assert!(access.begin(cmd).is_err());
        }
        access.configure(&serde_json::json!({"enabled":true,"hasPin":true}), true);
        assert!(access.begin("applock_get_config").is_ok());
        assert!(access.begin("applock_verify_pin").is_ok());
        assert!(access.begin("applock_save_config").is_err());
        assert!(access.begin("library_fts_status").is_err());
        Ok(())
    }

    #[test]
    fn lock_uses_receipt_times_and_ignores_a_second_cold_install() -> Result<()> {
        use crate::privacy::Receipt;
        use serde_json::json;
        for (seconds, expected) in [(299, false), (300, true), (301, true)] {
            let state = State::default();
            let config = json!({"enabled":true,"hasPin":true,"idleLockSeconds":300});
            let now = Instant::now();
            let Receipt::Cold(first) = state.privacy.lock().unwrap().receive("hidden", now)? else {
                panic!()
            };
            let Receipt::Cold(second) = state.privacy.lock().unwrap().receive("visible", now)?
            else {
                panic!()
            };
            state.install_privacy(&config);
            assert!(second.try_recv()? && first.try_recv()?);
            let unlock = || -> Result<u64> {
                let mut access = state.privacy.lock().unwrap();
                let epoch = access.begin("applock_verify_pin")?;
                access.finish("applock_verify_pin", epoch, &mut json!(true))?;
                Ok(access.resource_epoch().unwrap())
            };
            let epoch = unlock()?;
            state.install_privacy(&config);
            let _held = state.client.lock().unwrap();
            {
                let mut access = state.privacy.lock().unwrap();
                assert_eq!(access.resource_epoch(), Some(epoch));
                for at in [0, 200] {
                    assert!(matches!(
                        access.receive("hidden", now + Duration::from_secs(at))?,
                        Receipt::Ready(false)
                    ));
                }
                assert!(
                    matches!(access.receive("visible",now+Duration::from_secs(seconds))?,Receipt::Ready(locked) if locked==expected)
                );
            }
            assert_eq!(unlock()?, epoch + u64::from(expected));
        }
        Ok(())
    }

    #[test]
    fn focus_flicker_does_not_extend_the_cooldown() {
        let mut last = None;
        let start = Instant::now();
        assert!(foreground_due(&mut last, start));
        assert!(!foreground_due(&mut last, start + Duration::from_secs(59)));
        assert!(foreground_due(&mut last, start + Duration::from_secs(60)));
    }

    #[test]
    fn library_and_network_commands_use_their_own_lanes() {
        for (name, fields, expected) in [
            (
                "library_remove_books",
                &["bookIds", "options"] as &[&str],
                Lane::Remove,
            ),
            ("library_scan_folder_preview", &[], Lane::Library),
            (
                "library_commit_folder_scan",
                &["scanId", "options"],
                Lane::Library,
            ),
            ("library_import_paths", &["paths", "mode"], Lane::Library),
            ("library_fts_status", &[], Lane::Local),
            ("byos_get_network_prefs", &[], Lane::Local),
            ("byos_save_network_prefs", &["prefs"], Lane::Local),
        ] {
            assert_eq!(crate::fields(name), Some(fields), "{name}");
            assert_eq!(lane(name), expected, "{name}");
            assert_eq!(personal_only(name), expected == Lane::Local, "{name}");
        }
        for name in [
            "library_cancel_import",
            "library_get_op_state",
            "byos_get_sync_state",
        ] {
            assert_eq!(crate::fields(name), Some([].as_slice()), "{name}");
        }
    }

    #[test]
    fn v33_ipc_argument_names() {
        for (name, args) in [
            ("byos_cancel_sync", &["jobId"] as &[&str]),
            ("byos_sync_book", &["bookId"]),
            ("byos_batch_update_books", &["bookIds", "action"]),
            ("byos_audit_cloud", &[]),
            ("byos_prune_orphans", &[]),
            ("byos_list_history", &[]),
            ("byos_resolve_all_conflicts", &["resolution"]),
            ("app_get_update_prefs", &[]),
            ("app_save_update_prefs", &["prefs"]),
            ("app_download_update", &["input"]),
            ("app_cancel_update_download", &[]),
            ("app_install_update", &["savedPath"]),
            ("app_set_foreground_state", &["active"]),
        ] {
            assert_eq!(crate::fields(name), Some(args), "{name}");
        }
    }

    #[test]
    fn update_visibility_and_byos_lanes() {
        for (name, expected) in [
            ("byos_list_history", Lane::Local),
            ("app_get_update_prefs", Lane::Local),
            ("app_save_update_prefs", Lane::Local),
            ("app_set_foreground_state", Lane::Local),
            ("app_download_update", Lane::Personal),
            ("app_install_update", Lane::Personal),
        ] {
            assert!(personal_only(name), "{name}");
            assert_eq!(lane(name), expected, "{name}");
        }
        for name in [
            "byos_sync_book",
            "byos_batch_update_books",
            "byos_audit_cloud",
            "byos_prune_orphans",
            "byos_resolve_all_conflicts",
        ] {
            assert!(!personal_only(name), "{name}");
            assert_eq!(lane(name), Lane::Sync, "{name}");
        }
    }

    #[test]
    fn exact_json_budget_handles_escaping_and_utf8() {
        let input = serde_json::json!({"value":["中文\n", 403, "\"\\", null]});
        let length = input.to_string().len();
        assert!(fits_request(&input, length));
        assert!(!fits_request(&input, length - 1));
    }
    #[test]
    fn personal_commands_skip_account_restore_and_release_the_client_lock() {
        for (name, expected) in [
            ("fonts_list_system", Lane::Fonts),
            ("fonts_list_custom", Lane::CustomFonts),
            ("fonts_remove_custom", Lane::CustomFonts),
            ("fonts_remove_custom_batch", Lane::CustomFonts),
            ("fonts_import_custom", Lane::CustomFonts),
            ("fonts_import_picker", Lane::CustomFonts),
            ("fonts_import_from_path", Lane::CustomFonts),
            ("fonts_import_chunk", Lane::CustomFonts),
            ("api_origin_get", Lane::Personal),
            ("api_origin_set", Lane::Personal),
            ("api_origin_probe", Lane::Personal),
            ("byos_test_connection", Lane::Sync),
        ] {
            assert!(personal_only(name), "{name}");
            assert_eq!(lane(name), expected, "{name}");
        }
        assert!(!personal_only("auth_get_session"));
        assert!(!personal_only("byos_trigger_sync"));
    }
    #[test]
    fn askbox_commands_never_use_the_foreground_lane() {
        for name in ["askbox_get_page", "askbox_list_works", "askbox_run_action"] {
            assert_eq!(lane_for(name, &serde_json::json!({})), Lane::Remote);
        }
    }

    #[test]
    fn blocking_commands_use_separate_lanes() {
        for name in [
            "auth_get_session",
            "reading_enroll",
            "circle_list_feed",
            "inbox_list",
            "profile_update",
            "powlshaw_list_salon",
        ] {
            assert_eq!(lane(name), Lane::Remote);
        }
        for name in [
            "library_import_picker",
            "library_add_watch_root",
            "library_import_bytes",
        ] {
            assert_eq!(lane(name), Lane::Library);
        }
        assert_eq!(lane("byos_trigger_sync"), Lane::Sync);
        for name in [
            "auth_get_cached_session",
            "library_list_shelf",
            "reader_save_progress",
            "reader_list_marks",
            "byos_get_status",
            "reading_get_download_states",
        ] {
            assert_eq!(lane(name), Lane::Local);
        }
        for name in [
            "reading_list_lobby",
            "powlshaw_list_bulletins",
            "powlshaw_list_salon",
            "powlshaw_list_library_works",
        ] {
            assert_eq!(
                lane_for(name, &serde_json::json!({"cacheOnly":true})),
                Lane::Local
            );
            assert_eq!(lane_for(name, &serde_json::json!({}),), Lane::Remote);
        }
    }
}

#[cfg(all(test, desktop))]
mod concurrency_tests {
    use super::*;
    use crate::{commands, reader};
    use serde_json::json;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn promotion_keeps_font_or_rolls_back() -> Result<()> {
        let root = tempfile::tempdir()?;
        let state = State::default();
        let open = || -> Result<Client> {
            let personal = Partition::open(&root.path().join("personal"), "device")?;
            commands::prepare(&personal)?;
            Ok(Client {
                personal,
                root: root.path().to_owned(),
                account: None,
                vault: ps_keystore::native::SystemStore,
                host: state.host.clone(),
                sessions: Default::default(),
                reconciler: Default::default(),
                epoch: Default::default(),
                verified: false,
            })
        };
        *state.client.lock().unwrap() = Some(open()?);
        *state.personal_only.lock().unwrap() = true;
        {
            // Simulate a concurrent promotion waiting on the OS account vault.
            let _startup = state.startup.lock().unwrap();
            let config = json!({"enabled":true,"hasPin":true,"idleLockSeconds":300});
            state.local(|c| commands::set(&c.personal, "lock", &config))?;
            state.install_privacy(&config);
            let name = "applock_get_config";
            let epoch = state.privacy.lock().unwrap().begin(name)?;
            let mut result = state.local(|c| c.app_lock_config())?;
            state
                .privacy
                .lock()
                .unwrap()
                .finish(name, epoch, &mut result)?;
            assert_eq!(result["locked"], true);
            assert_eq!(result["hasPin"], true);
            assert!(!root.path().join("accounts").exists());
        }
        let mut worker = state.personal_worker()?;
        let font = crate::media::fonts(
            &mut worker,
            "fonts_import_custom",
            &json!({"filename":"a.ttf","base64Font":"AAEAAAAAAAAAAAAA"}),
        )?;
        let url = font["url"].as_str().unwrap();
        assert!(state.promote(|| anyhow::bail!("open failed")).is_err());
        assert!(*state.personal_only.lock().unwrap());
        assert!(state.host.handle(url).is_ok());
        assert_eq!(state.local(|c| Ok(c.personal.scope.clone()))?, "device");
        state.promote(open)?;
        assert!(!*state.personal_only.lock().unwrap());
        let mut full = state.personal_worker()?;
        assert_eq!(
            crate::media::fonts(&mut full, "fonts_list_custom", &json!({}))?[0],
            font
        );
        crate::media::fonts(&mut full, "fonts_remove_custom", &json!({"id":font["id"]}))?;
        assert!(state.host.handle(url).is_err());
        Ok(())
    }

    #[test]
    fn waiting_response_does_not_lock_shelf_notes_or_account_switch() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let state = State::default();
        let personal = Partition::open(&temp.path().join("personal"), "device")?;
        commands::prepare(&personal)?;
        let mut client = Client {
            personal,
            root: temp.path().into(),
            account: None,
            vault: ps_keystore::native::SystemStore,
            host: state.host.clone(),
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: false,
        };
        client.activate("old")?;
        let old = client.account.as_ref().unwrap();
        commands::set(
            old,
            "session",
            &json!({"accountScope":"other","authenticated":true}),
        )?;
        assert!(client.cached_session()?.is_null());
        commands::set(
            old,
            "session",
            &json!({"accountScope":"old","authenticated":true}),
        )?;
        assert_eq!(client.cached_session()?["accountScope"], "old");
        assert!(Partition::attach(&old.dir, "acct:new").is_err());
        for n in 1..=2 {
            let file = temp.path().join(format!("{n}.txt"));
            std::fs::write(&file, format!("A sentence from book {n}."))?;
            ps_importer::import(&mut client.personal, &file, ps_importer::Mode::Link)?;
        }
        *state.client.lock().unwrap() = Some(client);
        let (ready, waiting) = mpsc::sync_channel(0);
        let (send, recv) = mpsc::channel();
        std::thread::scope(|threads| -> Result<()> {
            let state = &state;
            let blocked = threads.spawn(move || {
                state.run_remote(|worker| {
                    ready.send(())?;
                    recv.recv_timeout(Duration::from_secs(15))?;
                    assert!(state.active(&worker.reconciler, |_| Ok(())).is_err());
                    assert_eq!(worker.account.as_ref().unwrap().scope, "acct:old");
                    assert!(remote::lock_readable(&worker.reconciler, "old", "old").is_err());
                    assert_eq!(
                        worker
                            .personal
                            .db
                            .query_row("SELECT count(*) FROM marks", [], |r| r
                                .get::<_, usize>(0))?,
                        2
                    );
                    Ok(())
                })
            });
            waiting.recv_timeout(Duration::from_secs(5))?;
            let begin = std::time::Instant::now();
            assert!(state.client.try_lock().is_ok());
            state.local(|c|{
                let shelf = c.shelf(None)?;
                assert_eq!(shelf.as_array().unwrap().len(),2);
                for row in shelf.as_array().unwrap() {
                    let book=&row["id"];
                    let hits=reader::execute(c,"reader_search_fts",&json!({"query":"sentence","bookId":book}))?;
                    assert_eq!(hits.as_array().unwrap().len(),1);
                    let mark=json!({"id":commands::id(),"bookId":book,"note":"local","exact":"sentence","anchorState":"attached","visibility":"private_self","startUtf16":2,"endUtf16":10});
                    reader::execute(c,"reader_upsert_mark",&json!({"mark":mark}))?;
                    reader::execute(c,"reader_save_progress",&json!({"params":{"bookId":book,"chapterIndex":0,"chapterKey":"ch-0","elapsedSeconds":10}}))?;
                }
                c.activate("new")?;
                assert!(c.cached_session()?.is_null());
                Ok(())
            })?;
            if std::env::var_os("PS_TEST_SLOW_RESPONSE").is_some() {
                eprintln!(
                    "local bookshelf, search, two marks, progress and account switch: {:?}",
                    begin.elapsed()
                );
                std::thread::sleep(Duration::from_secs(5));
            }
            send.send(())?;
            blocked.join().unwrap()
        })
    }
}
