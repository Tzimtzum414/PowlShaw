//! Library jobs run on attached connections. Only short, in-memory snapshots
//! cross lanes; neither progress delivery nor disk I/O holds the client lock.
use crate::{
    State,
    commands::{Client, id},
    native, remote,
};
use anyhow::Result;
use ps_db::{Partition, RemoveMode, StagedBookRemoval};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;

const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LibraryOpProgress {
    op_id: String,
    kind: &'static str,
    phase: &'static str,
    completed: usize,
    total: usize,
    current_title: Option<String>,
    imported_count: usize,
    failed_count: usize,
    cancellable: bool,
}

#[derive(Default)]
struct ActiveOpState {
    cancel: Option<Arc<AtomicBool>>,
    latest: Option<LibraryOpProgress>,
}

fn active() -> &'static Mutex<ActiveOpState> {
    static ACTIVE: OnceLock<Mutex<ActiveOpState>> = OnceLock::new();
    ACTIVE.get_or_init(Default::default)
}

pub fn current_op_state() -> Result<V> {
    let latest = lock(active()).latest.clone();
    Ok(serde_json::to_value(latest)?)
}

fn request_cancel() -> bool {
    let state = lock(active());
    if let Some(cancel) = &state.cancel {
        cancel.store(true, Ordering::Release);
        true
    } else {
        false
    }
}

pub fn cancel_active(_app: &AppHandle) -> Result<V> {
    let cancelled = request_cancel();
    #[cfg(target_os = "android")]
    let _ = native::call(_app, "cancelPick", json!({}));
    Ok(json!({"cancelled": cancelled}))
}

struct Operation<'a> {
    app: Option<&'a AppHandle>,
    progress: LibraryOpProgress,
    cancel: Arc<AtomicBool>,
    last: Option<Instant>,
}

impl<'a> Operation<'a> {
    fn begin(
        app: Option<&'a AppHandle>,
        kind: &'static str,
        phase: &'static str,
        total: usize,
    ) -> Self {
        let mut op = Self {
            app,
            progress: LibraryOpProgress {
                op_id: id(),
                kind,
                phase,
                completed: 0,
                total,
                current_title: None,
                imported_count: 0,
                failed_count: 0,
                cancellable: kind != "remove",
            },
            cancel: Arc::default(),
            last: None,
        };
        // Imports and scans are serialized by Lane::Library. A concurrent
        // removal must never replace their cancel handle or clear their state.
        {
            let mut state = lock(active());
            if op.progress.cancellable || state.latest.is_none() {
                state.cancel = op.progress.cancellable.then(|| op.cancel.clone());
                state.latest = Some(op.progress.clone());
            }
        }
        op.publish(phase);
        op
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn publish(&mut self, phase: &'static str) {
        let terminal = matches!(phase, "done" | "cancelled");
        let emit = terminal
            || self.progress.phase != phase
            || self.last.is_none_or(|t| t.elapsed() >= PROGRESS_INTERVAL);
        self.progress.phase = phase;
        let mut state = lock(active());
        if state
            .latest
            .as_ref()
            .is_none_or(|p| p.op_id != self.progress.op_id)
        {
            return;
        }
        if terminal {
            self.progress.cancellable = false;
            *state = ActiveOpState::default();
        } else {
            state.latest = Some(self.progress.clone());
        }
        drop(state);
        // A foreground resume can request a fresh snapshot between events.
        if !emit {
            return;
        }
        self.last = Some(Instant::now());
        if let Some(app) = self.app {
            let _ = app.emit_to("main", "ps-library-op-progress", &self.progress);
        }
    }

    #[cfg(desktop)]
    fn found(&mut self, count: usize) {
        self.progress.completed = count;
        self.publish("scanning");
    }
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        self.progress.current_title = None;
        self.publish(if self.cancelled() {
            "cancelled"
        } else {
            "done"
        });
    }
}

fn db_busy(error: &anyhow::Error) -> bool {
    matches!(
        error
            .downcast_ref::<rusqlite::Error>()
            .and_then(|e| e.sqlite_error_code()),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

pub fn classify_import_error(error: &anyhow::Error) -> &'static str {
    const CODES: &[&str] = &[
        "import_corrupt_archive",
        "import_storage_full",
        "import_db_busy",
        "import_cancelled",
        "import_file_changed",
        "import_no_readable_content",
        "import_drm_protected",
        "import_permission_denied",
        "import_file_too_large",
        "import_empty_file",
        "import_unsupported_format",
        "import_directory_unsupported",
        "import_scan_expired",
        "import_invalid_mode",
    ];
    let message = format!("{error:#}").to_ascii_lowercase();
    if let Some(&code) = CODES.iter().find(|&&code| message.contains(code)) {
        return code;
    }
    let contains = |terms: &[&str]| terms.iter().any(|&s| message.contains(s));
    let kind = error.downcast_ref::<io::Error>().map(io::Error::kind);
    if db_busy(error) || contains(&["sqlite_busy", "database is locked", "database is busy"]) {
        "import_db_busy"
    } else if kind == Some(io::ErrorKind::StorageFull)
        || error
            .downcast_ref::<rusqlite::Error>()
            .and_then(|e| e.sqlite_error_code())
            == Some(rusqlite::ErrorCode::DiskFull)
        || contains(&["no space left", "disk is full", "disk full", "sqlite_full"])
    {
        "import_storage_full"
    } else if kind == Some(io::ErrorKind::PermissionDenied)
        || contains(&["permission denied", "access is denied"])
    {
        "import_permission_denied"
    } else if contains(&["cancelled", "canceled"]) {
        "import_cancelled"
    } else if contains(&["file changed"]) {
        "import_file_changed"
    } else if contains(&["drm protected", "encrypted archive", "password required"]) {
        "import_drm_protected"
    } else if contains(&[
        "invalid zip",
        "corrupt archive",
        "corrupt zip",
        "zip archive error",
    ]) {
        "import_corrupt_archive"
    } else if contains(&["no readable", "no chapters"]) {
        "import_no_readable_content"
    } else if contains(&["file too large"]) {
        "import_file_too_large"
    } else if contains(&["empty file"]) {
        "import_empty_file"
    } else if contains(&["unsupported format"]) {
        "import_unsupported_format"
    } else {
        native::import_error_code(error)
    }
}

static PURGE_RUNNING: AtomicBool = AtomicBool::new(false);
static PURGE_WAKE: AtomicBool = AtomicBool::new(false);
static FTS_RUNNING: AtomicBool = AtomicBool::new(false);
static FTS_WAKE: AtomicBool = AtomicBool::new(false);
// A data-root move must not copy a live index or leave a writer on the old root.
static FTS_CONNECTIONS: Mutex<()> = Mutex::new(());
static FTS_PAUSED: AtomicBool = AtomicBool::new(false);

pub fn pause_fts_for_move() -> impl Drop {
    struct Pause {
        _guard: MutexGuard<'static, ()>,
    }
    impl Drop for Pause {
        fn drop(&mut self) {
            FTS_PAUSED.store(false, Ordering::Release);
        }
    }
    FTS_PAUSED.store(true, Ordering::Release);
    Pause {
        _guard: lock(&FTS_CONNECTIONS),
    }
}
static PURGE_TARGETS: Mutex<Vec<(PathBuf, String)>> = Mutex::new(Vec::new());

// Serialize only the start/exit handshake. An arriving wake either belongs to
// the current loop or starts a new one, even between the final SELECT and exit.
fn start_worker(
    name: &str,
    running: &'static AtomicBool,
    wake: &'static AtomicBool,
    mut run: impl FnMut() + Send + 'static,
) {
    static GATE: Mutex<()> = Mutex::new(());
    let _gate = lock(&GATE);
    if running.swap(true, Ordering::AcqRel) {
        wake.store(true, Ordering::Release);
        return;
    }
    wake.store(false, Ordering::Release);
    let result = thread::Builder::new().name(name.into()).spawn(move || {
        loop {
            run();
            let _gate = lock(&GATE);
            if !wake.swap(false, Ordering::AcqRel) {
                running.store(false, Ordering::Release);
                break;
            }
        }
    });
    if result.is_err() {
        running.store(false, Ordering::Release);
    }
}

fn retry_busy<T>(mut f: impl FnMut() -> Result<T>) -> Result<T> {
    for _ in 0..5 {
        match f() {
            Err(e) if db_busy(&e) => thread::sleep(Duration::from_millis(150)),
            result => return result,
        }
    }
    f()
}

fn attach(dir: &std::path::Path, scope: &str) -> Result<Partition> {
    retry_busy(|| Partition::attach_worker(dir, scope))
}

fn account_checkpoint_pending(p: &Partition) -> bool {
    // ps_db can consume WalCheckpointBusy after committing the final chunk.
    // This connection has a zero busy timeout, so a reader never stalls us.
    p.db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .unwrap_or(true)
}

fn drain_purges(targets: Vec<(PathBuf, String)>, mut sweep: impl FnMut(&Partition)) {
    // Keep each account's own identity across logout/login, and isolate a
    // stale/unavailable partition from the other queues.
    let mut partitions: VecDeque<_> = targets
        .into_iter()
        .filter_map(|(dir, scope)| attach(&dir, &scope).ok())
        .collect();
    if let Some(device) = partitions.iter().find(|p| p.scope == "device") {
        let _ = retry_busy(|| device.finish_personal_unlinks());
    }
    while let Some(mut p) = partitions.pop_front() {
        let more = retry_busy(|| {
            if !p.has_pending_purges()? {
                return Ok(false);
            }
            match p.drain_pending_purges_chunk(256) {
                Ok(false) if p.scope != "device" && account_checkpoint_pending(&p) => {
                    sweep(&p);
                    Ok(false)
                }
                Err(e) if p.scope != "device" && e.is::<ps_db::WalCheckpointBusy>() => {
                    sweep(&p);
                    p.has_pending_purges()
                }
                result => result,
            }
        });
        if matches!(more, Ok(true)) {
            partitions.push_back(p);
        }
        if !partitions.is_empty() {
            thread::sleep(Duration::from_millis(12));
        }
    }
}

pub fn wake_purge_worker(
    app: &AppHandle,
    personal_dir: PathBuf,
    account: Option<(PathBuf, String)>,
) {
    {
        let mut targets = lock(&PURGE_TARGETS);
        for target in std::iter::once((personal_dir, "device".into())).chain(account) {
            if !targets.contains(&target) {
                targets.push(target);
            }
        }
    }
    let app = app.clone();
    start_worker("library-purge", &PURGE_RUNNING, &PURGE_WAKE, move || {
        let targets = std::mem::take(&mut *lock(&PURGE_TARGETS));
        drain_purges(targets, |p| {
            // A login may have changed while the previous account was draining.
            let session = app.state::<State>().local(|client| {
                Ok(client
                    .account
                    .as_ref()
                    .filter(|a| a.scope == p.scope && a.dir == p.dir)
                    .map(|_| client.reconciler.clone()))
            });
            if let Ok(Some(session)) = session {
                remote::queue_cleanup_sweep(&session);
            } else {
                // Never send a stale account's cleanup to the new session.
                for _ in 0..5 {
                    thread::sleep(Duration::from_millis(150));
                    if !account_checkpoint_pending(p) {
                        break;
                    }
                }
            }
        });
    });
}

struct FtsTarget {
    dir: PathBuf,
    scope: String,
    // Each active account starts with its own zero epoch. Deactivation
    // increments the old epoch before publishing a replacement.
    epoch: Option<Arc<std::sync::atomic::AtomicU64>>,
}

impl FtsTarget {
    fn current(&self) -> bool {
        self.epoch
            .as_ref()
            .is_none_or(|epoch| epoch.load(Ordering::Acquire) == 0)
    }

    fn personal(dir: &std::path::Path) -> Self {
        Self {
            dir: dir.to_owned(),
            scope: "device".into(),
            epoch: None,
        }
    }
}

fn fts_targets(client: &Client) -> Vec<FtsTarget> {
    let mut targets = vec![FtsTarget::personal(&client.personal.dir)];
    if let Some((dir, scope)) = account_target(client) {
        targets.push(FtsTarget {
            dir,
            scope,
            epoch: Some(client.epoch.clone()),
        });
    }
    targets
}

fn index_books(
    targets: &[FtsTarget],
    mut report: impl FnMut(usize, bool),
    mut retry_delay: impl FnMut(Duration),
) -> Result<()> {
    let mut retried = false;
    let mut pending = 0;
    loop {
        let pass = (|| -> Result<()> {
            let mut queues = VecDeque::new();
            let mut failed = None;
            let mut count = 0;
            for target in targets.iter().filter(|t| t.current()) {
                match attach(&target.dir, &target.scope).and_then(|p| {
                    let n = retry_busy(|| p.pending_fts_count())?;
                    Ok((p, n))
                }) {
                    Ok((p, n)) if n > 0 => {
                        count += n;
                        queues.push_back((target, p));
                    }
                    Ok(_) => {}
                    Err(e) => failed = Some(e),
                }
            }
            if count > 0 {
                pending = count;
                report(pending, true);
            }
            let mut last = Instant::now();
            // Round robin. A busy or closed account cannot strand device work.
            while let Some((target, mut p)) = queues.pop_front() {
                if FTS_WAKE.load(Ordering::Acquire) || FTS_PAUSED.load(Ordering::Acquire) {
                    // The start/exit handshake will snapshot the new targets.
                    return Ok(());
                }
                if target.current() {
                    match retry_busy(|| {
                        if !target.current() {
                            return Ok((0, false));
                        }
                        p.drain_pending_fts_chunk(ps_db::MAX_PARAGRAPHS)
                    }) {
                        Ok((_, more)) => {
                            retried = false;
                            if more {
                                queues.push_back((target, p));
                            }
                        }
                        Err(e) => failed = Some(e),
                    }
                }
                if queues.is_empty() {
                    break;
                }
                if last.elapsed() >= PROGRESS_INTERVAL && failed.is_none() {
                    pending = queues
                        .iter()
                        .filter(|(t, _)| t.current())
                        .try_fold(0, |n, (_, p)| p.pending_fts_count().map(|m| n + m))
                        .unwrap_or(pending);
                    report(pending, true);
                    last = Instant::now();
                }
                let importing = lock(active())
                    .latest
                    .as_ref()
                    .is_some_and(|op| op.kind == "import");
                thread::sleep(Duration::from_millis(if importing { 120 } else { 20 }));
            }
            failed.map_or(Ok(()), Err)
        })();
        match pass {
            Err(e) if db_busy(&e) && !retried => {
                retried = true;
                retry_delay(Duration::from_millis(250));
            }
            result => {
                if (pending != 0 || result.is_ok())
                    && !FTS_WAKE.load(Ordering::Acquire)
                    && !FTS_PAUSED.load(Ordering::Acquire)
                {
                    report(if result.is_ok() { 0 } else { pending }, false);
                }
                return result;
            }
        }
    }
}

pub fn wake_fts_worker(app: &AppHandle) {
    let app = app.clone();
    start_worker("library-fts", &FTS_RUNNING, &FTS_WAKE, move || {
        let _connections = lock(&FTS_CONNECTIONS);
        if FTS_PAUSED.load(Ordering::Acquire) {
            return;
        }
        // Only copy paths and the session token under the foreground mutex.
        let Ok(targets) = app.state::<State>().local(|c| Ok(fts_targets(c))) else {
            return;
        };
        let report = |pending, indexing| {
            let _ = app.emit_to(
                "main",
                "ps-fts-index-progress",
                json!({"pendingBooks": pending, "indexing": indexing}),
            );
        };
        if let Err(error) = index_books(&targets, report, thread::sleep) {
            let reason = if db_busy(&error) {
                "busy"
            } else {
                "database error"
            };
            eprintln!("Library indexing paused ({reason})");
        }
    });
}

pub fn fts_status(p: &Partition, account: Option<&Partition>) -> Result<V> {
    let pending = p.pending_fts_count()?
        + account
            .map(Partition::pending_fts_count)
            .transpose()?
            .unwrap_or(0);
    Ok(
        json!({"pendingBooks": pending, "indexing": pending > 0 && FTS_RUNNING.load(Ordering::Acquire)}),
    )
}

fn account_target(client: &Client) -> Option<(PathBuf, String)> {
    client
        .account
        .as_ref()
        .map(|p| (p.dir.clone(), p.scope.clone()))
}

// Manual EPUB maintenance also needs the platform descriptor for linked SAF files.
#[cfg(target_os = "android")]
pub(crate) static READER_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

pub fn ensure_background_workers(app: &AppHandle) {
    #[cfg(target_os = "android")]
    READER_APP.get_or_init(|| app.clone());
    let state = app.state::<State>();
    if let Ok((dir, account, pending)) = state.local(|c| {
        let pending = c.parts().any(|p| p.pending_fts_count().unwrap_or(1) > 0);
        Ok((c.personal.dir.clone(), account_target(c), pending))
    }) {
        wake_purge_worker(app, dir, account);
        if pending {
            wake_fts_worker(app);
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Removal {
    #[default]
    RemoveEntry,
    ReleaseCopy,
    DeleteWithFile,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RemovalOptions {
    mode: Removal,
    delete_disk_file: bool,
    purge_reading_data: bool,
    delete_cloud_copy: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemovalRequest {
    book_ids: Vec<String>,
    options: Option<RemovalOptions>,
}

impl RemovalRequest {
    fn parse(args: &V) -> Result<Self> {
        let mut request: Self = serde_json::from_value(args.clone())?;
        let mut seen = HashSet::new();
        request.book_ids.retain(|id| seen.insert(id.clone()));
        Ok(request)
    }
}

fn stage_batch(
    p: &mut Partition,
    ids: &[&str],
    mode: RemoveMode,
    options: &RemovalOptions,
    staged: &mut HashMap<String, StagedBookRemoval>,
    failures: &mut HashMap<String, &'static str>,
) {
    if ids.is_empty() {
        return;
    }
    match p.stage_remove_with_options(
        ids,
        mode,
        options.purge_reading_data,
        options.delete_cloud_copy,
    ) {
        Ok(books) => {
            for book in books {
                staged.insert(book.book_id.clone(), book);
            }
        }
        Err(_) => {
            for &id in ids {
                failures.insert(id.into(), "remove_failed");
            }
        }
    }
}

fn stage_removals(
    personal: &mut Partition,
    account: Option<&mut Partition>,
    request: RemovalRequest,
    mut delete: impl FnMut(&str) -> V,
    wake: impl FnOnce(),
    op: &mut Operation<'_>,
) -> Result<V> {
    let opts = request.options.unwrap_or_default();
    let release = matches!(opts.mode, Removal::ReleaseCopy);
    let delete_file = opts.delete_disk_file || matches!(opts.mode, Removal::DeleteWithFile);
    let mut local = Vec::new();
    let mut offline = Vec::new();
    let mut failures = HashMap::new();
    {
        let mut find = personal
            .db
            .prepare_cached("SELECT storage_mode FROM local_books WHERE id=?")?;
        let mut account_find = account
            .as_ref()
            .map(|p| {
                p.db.prepare_cached("SELECT EXISTS(SELECT 1 FROM local_books WHERE id=?)")
            })
            .transpose()?;
        for id in &request.book_ids {
            if let Some(storage) = find.query_row([id], |r| r.get::<_, String>(0)).optional()? {
                if release && storage != "copy" {
                    failures.insert(id.clone(), "release_requires_copy");
                } else {
                    local.push(id.as_str());
                }
            } else if let Some(stmt) = &mut account_find
                && stmt.query_row([id], |r| r.get::<_, bool>(0))?
            {
                offline.push(id.as_str());
            } else {
                failures.insert(id.clone(), "book_not_found");
            }
        }
    }
    let mode = if release {
        RemoveMode::ReleaseCopy
    } else {
        RemoveMode::RemoveEntry
    };
    let mut staged = HashMap::new();
    stage_batch(personal, &local, mode, &opts, &mut staged, &mut failures);
    // Co-reading entries represent only this device's cache. Never follow a
    // binding from the account database or mutate its remote enrollment.
    let personal_ids: HashSet<_> = local.into_iter().collect();
    if let Some(p) = account {
        stage_batch(
            p,
            &offline,
            RemoveMode::RemoveEntry,
            &RemovalOptions::default(),
            &mut staged,
            &mut failures,
        );
    }
    wake();

    let mut removed = Vec::new();
    let mut released = Vec::new();
    let mut failed = Vec::new();
    let mut details = Vec::new();
    let mut disk = Vec::new();
    let mut disk_failed = false;
    for id in &request.book_ids {
        if let Some(book) = staged.remove(id) {
            if book.mode == RemoveMode::ReleaseCopy {
                released.push(id);
            } else {
                removed.push(id);
            }
            if delete_file
                && personal_ids.contains(id.as_str())
                && book.storage_mode == "link"
                && let Some(uri) = book.linked_uri
            {
                op.progress.current_title = Some(book.title.clone());
                op.publish("removing");
                let mut result = delete(&uri);
                disk_failed |= !matches!(result["status"].as_str(), Some("deleted" | "trashed"));
                result["bookId"] = json!(id);
                result["title"] = json!(book.title);
                disk.push(result);
            }
        } else {
            // Staging skips rows already released or pending a prior removal.
            let reason = failures.get(id).copied().unwrap_or("already_staged");
            failed.push(id);
            details.push(json!({"bookId": id, "reason": reason}));
        }
        op.progress.completed += 1;
        op.progress.failed_count = failed.len();
        op.publish("removing");
    }
    Ok(json!({
        "cloudDeletePendingBookIds":removed.iter().filter(|id|opts.delete_cloud_copy && personal_ids.contains(id.as_str())).collect::<Vec<_>>(),
        "removedBookIds": removed, "releasedBookIds": released,
        "failedBookIds": failed, "failedDetails": details,
        "diskFileResults": disk, "partial": !failed.is_empty() || disk_failed
    }))
}

pub fn remove_books(worker: &mut Client, app: &AppHandle, args: &V) -> Result<V> {
    let request = RemovalRequest::parse(args)?;
    app.state::<State>().active(&worker.reconciler, |client| {
        for id in &request.book_ids {
            client.close_book(id);
        }
        Ok(())
    })?;
    let dir = worker.personal.dir.clone();
    let account = account_target(worker);
    let mut op = Operation::begin(Some(app), "remove", "removing", request.book_ids.len());
    stage_removals(
        &mut worker.personal,
        worker.account.as_mut(),
        request,
        |uri| delete_external_disk_file(app, uri),
        || wake_purge_worker(app, dir, account),
        &mut op,
    )
}

#[cfg(desktop)]
fn disk_error(error: io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::PermissionDenied => "permission_denied",
        io::ErrorKind::NotFound => "not_found",
        _ => "unsupported",
    }
}

#[cfg(desktop)]
fn regular_file(path: &std::path::Path) -> Result<(), &'static str> {
    if !path.is_absolute() {
        return Err("unsupported");
    }
    let metadata = path.symlink_metadata().map_err(disk_error)?;
    if !metadata.is_file() || metadata.is_symlink() {
        return Err("unsupported");
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return Err("unsupported");
        }
    }
    Ok(())
}

#[cfg(all(desktop, target_os = "windows"))]
fn trash(path: &std::path::Path) -> Result<bool, &'static str> {
    use windows_sys::Win32::UI::Shell::{
        FO_DELETE, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, SHFILEOPSTRUCTW,
        SHFileOperationW,
    };
    // The shell does not accept the verbatim prefix used by canonicalize().
    let raw = path.to_str().ok_or("unsupported")?;
    let unc;
    let path = if let Some(tail) = raw.strip_prefix(r"\\?\UNC\") {
        unc = format!(r"\\{tail}");
        &unc
    } else {
        raw.strip_prefix(r"\\?\").unwrap_or(raw)
    };
    if !std::path::Path::new(path).is_absolute()
        || path.contains(['*', '?', '\0'])
        || path.starts_with(r"\\.\")
        || path.split('\\').any(|p| p.ends_with(['.', ' ']))
        || path.get(2..).is_some_and(|s| s.contains(':'))
    {
        return Err("unsupported");
    }
    let wide: Vec<_> = path.encode_utf16().chain([0, 0]).collect();
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: wide.as_ptr(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT) as _,
        ..Default::default()
    };
    // SAFETY: the double-NUL list contains exactly one validated absolute
    // filename and lives until the synchronous shell call returns.
    let code = unsafe { SHFileOperationW(&mut op) };
    if op.fAnyOperationsAborted != 0 {
        return Err("permission_denied");
    }
    match code {
        0 => Ok(true),
        2 | 3 => Err("not_found"),
        5 | 32 => Err("permission_denied"),
        50 | 120 => Ok(false), // unsupported / not implemented
        _ => Err("unsupported"),
    }
}

#[cfg(all(desktop, not(target_os = "windows")))]
fn trash(path: &std::path::Path) -> Result<bool, &'static str> {
    use std::process::{Command, Stdio};
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.args([
            "-e",
            "on run argv",
            "-e",
            "tell application \"Finder\" to delete POSIX file (item 1 of argv)",
            "-e",
            "end run",
        ]);
        cmd
    };
    #[cfg(not(target_os = "macos"))]
    let mut cmd = {
        let mut cmd = Command::new("gio");
        cmd.args(["trash", "--"]);
        cmd
    };
    let mut child = match cmd
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(disk_error(e)),
    };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(true),
            Ok(Some(_)) => return Err("unsupported"),
            Ok(None) if start.elapsed() < Duration::from_secs(5) => {
                thread::sleep(Duration::from_millis(25))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("unsupported");
            }
        }
    }
}

#[cfg(desktop)]
fn delete_regular_file(
    path: &std::path::Path,
    recycle: impl FnOnce(&std::path::Path) -> Result<bool, &'static str>,
) -> &'static str {
    let result = regular_file(path)
        .and_then(|()| recycle(path))
        .and_then(|trashed| {
            if trashed {
                return Ok("trashed");
            }
            // Revalidate the fallback target after calling the platform utility.
            regular_file(path)?;
            std::fs::remove_file(path).map_err(disk_error)?;
            Ok("deleted")
        });
    result.unwrap_or_else(|reason| reason)
}

#[cfg(desktop)]
fn delete_external_disk_file(_app: &AppHandle, uri: &str) -> V {
    json!({"status": delete_regular_file(std::path::Path::new(uri), trash)})
}

#[cfg(mobile)]
fn delete_external_disk_file(_app: &AppHandle, _uri: &str) -> V {
    #[cfg(target_os = "android")]
    if _uri.starts_with("content://") {
        return match native::call(_app, "deleteDocument", json!({"key": _uri})) {
            Ok(response) => {
                let mut result = json!({"status": response["status"].as_str().unwrap_or(
                    if response["deleted"] == true { "deleted" } else { "unsupported" })});
                if response["reason"].is_string() {
                    result["reason"] = response["reason"].clone();
                }
                result
            }
            Err(_) => json!({"status": "permission_denied"}),
        };
    }
    json!({"status": "unsupported"})
}

#[cfg(desktop)]
pub use imports::import_paths;
#[cfg(any(desktop, target_os = "android"))]
pub use imports::{commit_folder_scan, import_picker, scan_folder_preview};

#[cfg(any(desktop, target_os = "android"))]
mod imports {
    use super::*;
    use crate::commands::text;
    use anyhow::{Context, ensure};
    use ps_importer::{ImportOptions, Mode};
    use std::collections::BTreeMap;

    struct PendingScanEntry {
        name: String,
        subfolder: Option<String>,
        already_imported: bool,
        #[cfg(desktop)]
        path: PathBuf,
        #[cfg(target_os = "android")]
        uri: String,
        #[cfg(target_os = "android")]
        persisted: bool,
    }

    #[cfg(desktop)]
    impl From<ps_importer::DiscoveredBookFile> for PendingScanEntry {
        fn from(file: ps_importer::DiscoveredBookFile) -> Self {
            Self {
                path: file.path,
                name: file.name,
                subfolder: file.top_subfolder,
                already_imported: file.already_imported,
            }
        }
    }

    struct PendingFolderScan {
        root_path: Option<String>,
        root_name: String,
        can_watch: bool,
        entries: Vec<PendingScanEntry>,
        skipped: usize,
        truncated: bool,
    }

    #[derive(Default)]
    struct Tickets {
        order: VecDeque<String>,
        scans: HashMap<String, PendingFolderScan>,
    }

    impl Tickets {
        fn save(&mut self, scan: PendingFolderScan) -> V {
            let key = id();
            let mut already = 0;
            let mut counts = BTreeMap::new();
            for entry in &scan.entries {
                if entry.already_imported {
                    already += 1;
                } else if let Some(name) = &entry.subfolder {
                    *counts.entry(name).or_insert(0usize) += 1;
                }
            }
            let subfolders: Vec<_> = counts
                .into_iter()
                .map(|(name, count)| json!({"name": name, "count": count}))
                .collect();
            let preview = json!({
                "scanId": key, "rootName": scan.root_name, "canWatch": scan.can_watch,
                "foundCount": scan.entries.len(), "newCount": scan.entries.len() - already,
                "alreadyImportedCount": already, "subfolders": subfolders,
                "skippedCount": scan.skipped, "truncated": scan.truncated,
            });
            if self.order.len() == 4
                && let Some(expired) = self.order.pop_front()
            {
                self.scans.remove(&expired);
            }
            self.order.push_back(key.clone());
            self.scans.insert(key, scan);
            preview
        }

        fn take(&mut self, key: &str) -> Result<PendingFolderScan> {
            self.order.retain(|k| k != key);
            self.scans.remove(key).context("import_scan_expired")
        }
    }

    fn tickets() -> &'static Mutex<Tickets> {
        static TICKETS: OnceLock<Mutex<Tickets>> = OnceLock::new();
        TICKETS.get_or_init(Default::default)
    }

    #[cfg(desktop)]
    fn discover(
        p: &Partition,
        root: &std::path::Path,
        op: &mut Operation<'_>,
    ) -> Result<PendingFolderScan> {
        let cancel = op.cancel.clone();
        let scan =
            ps_importer::discover_folder(p, root, Some(&cancel), |found, _| op.found(found))?;
        Ok(PendingFolderScan {
            root_name: root
                .file_name()
                .unwrap_or(root.as_os_str())
                .to_string_lossy()
                .into_owned(),
            root_path: Some(scan.root.to_str().context("path encoding")?.to_owned()),
            can_watch: true,
            entries: scan.files.into_iter().map(Into::into).collect(),
            skipped: scan.skipped_count,
            truncated: scan.truncated,
        })
    }

    #[cfg(target_os = "android")]
    fn pick_documents(
        p: &Partition,
        app: &AppHandle,
        folder: bool,
        op: &mut Operation<'_>,
    ) -> Result<Option<PendingFolderScan>> {
        let response: V = native::call(
            app,
            "pick",
            json!({"multiple":true,"folder":folder,"persist":true}),
        )?;
        if response.is_null() || response["cancelled"] == true || op.cancelled() {
            op.cancel.store(true, Ordering::Release);
            return Ok(None);
        }
        let files = response
            .as_array()
            .or_else(|| response["files"].as_array())
            .or_else(|| response["items"].as_array())
            .context("import_empty_file")?;
        if files.is_empty() {
            return Ok(None);
        }
        let mut existing =
            p.db.prepare_cached("SELECT EXISTS(SELECT 1 FROM file_bindings WHERE uri=?)")?;
        let mut entries = Vec::new();
        let mut skipped = response["skippedCount"].as_u64().unwrap_or(0) as usize;
        for file in files.iter().take(ps_importer::MAX_SCAN_FILES) {
            if op.cancelled() {
                return Ok(None);
            }
            let uri = file["uri"]
                .as_str()
                .or_else(|| file["key"].as_str())
                .context("import_permission_denied")?;
            let name = text(file, "name")?;
            if folder
                && !name
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| ps_importer::is_supported_ebook_extension(ext))
            {
                skipped += 1;
                continue;
            }
            entries.push(PendingScanEntry {
                name: name.into(),
                uri: uri.into(),
                persisted: file["persisted"].as_bool().unwrap_or(false),
                subfolder: file["subfolder"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned),
                already_imported: folder && existing.query_row([uri], |r| r.get(0))?,
            });
            op.progress.completed = entries.len();
            op.publish("scanning");
        }
        Ok(Some(PendingFolderScan {
            root_path: None,
            root_name: response["rootName"].as_str().unwrap_or_default().into(),
            can_watch: false,
            entries,
            skipped,
            truncated: response["truncated"] == true || files.len() > ps_importer::MAX_SCAN_FILES,
        }))
    }

    pub fn scan_folder_preview(worker: &mut Client, app: &AppHandle) -> Result<V> {
        #[cfg(desktop)]
        let Some(root) = app.dialog().file().blocking_pick_folder() else {
            return Ok(V::Null);
        };
        let mut op = Operation::begin(Some(app), "scan", "scanning", 0);
        #[cfg(desktop)]
        let scan = match discover(&worker.personal, &root.into_path()?, &mut op) {
            Err(_) if op.cancelled() => return Ok(V::Null),
            result => result?,
        };
        #[cfg(target_os = "android")]
        let Some(scan) = pick_documents(&worker.personal, app, true, &mut op)? else {
            return Ok(V::Null);
        };
        if op.cancelled() {
            return Ok(V::Null);
        }
        op.progress.total = scan.entries.len();
        op.progress.completed = op.progress.total;
        Ok(lock(tickets()).save(scan))
    }

    fn parse_mode(args: &V) -> Result<Mode> {
        match &args["mode"] {
            V::Null => Ok(Mode::Copy),
            v if v == "copy" => Ok(Mode::Copy),
            v if v == "link" => Ok(Mode::Link),
            _ => anyhow::bail!("import_invalid_mode"),
        }
    }

    #[cfg(desktop)]
    fn import_one(
        p: &mut Partition,
        file: &PendingScanEntry,
        options: ImportOptions,
        _op: &Operation<'_>,
    ) -> Result<String> {
        ps_importer::import_with_options(p, &file.path, options)?
            .context("import_no_readable_content")
    }

    #[cfg(target_os = "android")]
    fn import_one(
        p: &mut Partition,
        file: &PendingScanEntry,
        options: ImportOptions,
        op: &Operation<'_>,
    ) -> Result<String> {
        use std::io::Read;
        ensure!(
            file.uri.starts_with("content://") && (options.mode != Mode::Link || file.persisted),
            "import_permission_denied"
        );
        let source = native::descriptor(op.app.context("picker")?, &file.uri, "r")?;
        let tmp = tempfile::tempdir_in(&p.dir)?;
        let name = std::path::Path::new(&file.name)
            .file_name()
            .context("import_unsupported_format")?;
        let path = tmp.path().join(name);
        let mut out = std::fs::File::create_new(&path)?;
        let size = io::copy(&mut source.take(ps_importer::MAX + 1), &mut out)?;
        drop(out);
        ensure!(size <= ps_importer::MAX, "import_file_too_large");
        ensure!(!op.cancelled(), "import_cancelled");
        let book = ps_importer::import_with_options(p, &path, options)?
            .context("import_no_readable_content")?;
        if options.mode == Mode::Link {
            // An explicit re-import may return a previously bound book. Only
            // replace the temporary binding created by this invocation.
            p.db.execute(
                "UPDATE file_bindings SET uri=?1,permission_ref=?1 WHERE book_id=?2 AND uri=?3",
                rusqlite::params![
                    file.uri,
                    book,
                    path.canonicalize()?.to_str().context("path encoding")?
                ],
            )?;
        }
        Ok(book)
    }

    // Resolve groups lazily after a successful import. A cancelled scan or a
    // folder containing only invalid books must not create empty groups.
    #[derive(Default)]
    struct Groups {
        ids: HashMap<String, String>,
        next: i64,
    }

    impl Groups {
        fn load(p: &Partition) -> Result<Self> {
            let mut groups = Self::default();
            for group in p.groups()? {
                groups.next = groups.next.max(group.sort_order.saturating_add(1));
                groups.ids.entry(group.name).or_insert(group.id);
            }
            Ok(groups)
        }

        fn assign(&mut self, p: &Partition, name: &str, book: &str) -> Result<()> {
            if let Some(group) = self.ids.get(name) {
                return p.membership(group, book, true);
            }
            let key = id();
            let tx = p.db.unchecked_transaction()?;
            p.save_group(&key, name, self.next)?;
            p.membership(&key, book, true)?;
            tx.commit()?;
            self.next = self.next.saturating_add(1);
            self.ids.insert(name.to_owned(), key);
            Ok(())
        }
    }

    fn shelf_changed(app: Option<&AppHandle>) {
        if let Some(app) = app {
            let _ = app.emit_to("main", "ps-shelf-changed", ());
        }
    }

    #[derive(Default)]
    struct Batch {
        ids: Vec<String>,
        failures: Vec<V>,
    }

    fn import_entries(
        p: &mut Partition,
        entries: Vec<PendingScanEntry>,
        mode: Mode,
        group_by_subfolder: bool,
        op: &mut Operation<'_>,
    ) -> Result<Batch> {
        let mut groups = group_by_subfolder.then(|| Groups::load(p)).transpose()?;
        let mut batch = Batch::default();
        let mut last = Instant::now();
        let mut unpublished = 0;
        op.progress.completed = 0;
        op.progress.total = entries.len();
        op.publish("importing");
        for file in entries {
            if op.cancelled() {
                break;
            }
            op.progress.current_title = Some(file.name.clone());
            op.publish("importing");
            let options = ImportOptions {
                mode,
                explicit: true,
                defer_fts: true,
            };
            let result = import_one(p, &file, options, op).and_then(|book| {
                batch.ids.push(book.clone());
                unpublished += 1;
                if batch.ids.len() == 1
                    && let Some(app) = op.app
                {
                    wake_fts_worker(app);
                }
                if let (Some(groups), Some(name)) = (&mut groups, &file.subfolder) {
                    groups.assign(p, name, &book)?;
                }
                Ok(())
            });
            if let Err(error) = result {
                let code = classify_import_error(&error);
                if code == "import_cancelled" {
                    op.cancel.store(true, Ordering::Release);
                    break;
                }
                batch
                    .failures
                    .push(json!({"name": file.name, "code": code}));
            }
            op.progress.completed += 1;
            op.progress.imported_count = batch.ids.len();
            op.progress.failed_count = batch.failures.len();
            op.publish("importing");
            if unpublished >= 6 || (unpublished > 0 && last.elapsed() >= Duration::from_millis(400))
            {
                shelf_changed(op.app);
                last = Instant::now();
                unpublished = 0;
            }
        }
        if unpublished > 0 {
            shelf_changed(op.app);
        }
        if !batch.ids.is_empty()
            && let Some(app) = op.app
        {
            wake_fts_worker(app);
        }
        Ok(batch)
    }

    fn response(worker: &mut Client, batch: Batch, cancelled: bool) -> Result<V> {
        let books = worker.imported_books(&batch.ids, Vec::new())?;
        if batch.failures.is_empty() && !cancelled {
            Ok(books)
        } else {
            Ok(json!({"books": books, "failures": batch.failures, "cancelled": cancelled}))
        }
    }

    pub fn commit_folder_scan(worker: &mut Client, app: &AppHandle, args: &V) -> Result<V> {
        let options = &args["options"];
        let mode = parse_mode(options)?;
        let mut scan = lock(tickets()).take(text(args, "scanId")?)?;
        scan.entries.retain(|entry| !entry.already_imported);
        let mut op = Operation::begin(Some(app), "import", "importing", scan.entries.len());
        let batch = import_entries(
            &mut worker.personal,
            scan.entries,
            mode,
            options["groupBySubfolder"] == true,
            &mut op,
        )?;
        if options["watchFolder"] == true
            && mode == Mode::Link
            && scan.can_watch
            && !op.cancelled()
            && let Some(root) = scan.root_path
        {
            worker.personal.db.execute(
                "INSERT OR REPLACE INTO watch_roots VALUES(?,?,unixepoch()*1000)",
                rusqlite::params![root, batch.ids.len().to_string()],
            )?;
        }
        response(worker, batch, op.cancelled())
    }

    #[cfg(desktop)]
    pub fn import_paths(worker: &mut Client, app: &AppHandle, args: &V) -> Result<V> {
        let paths: Vec<PathBuf> = serde_json::from_value(args["paths"].clone())?;
        ensure!(
            paths.iter().all(|path| path.is_absolute()),
            "import_permission_denied"
        );
        let mode = parse_mode(args)?;
        let mut op = Operation::begin(Some(app), "import", "scanning", 0);
        let cancel = op.cancel.clone();
        let scan = match ps_importer::expand_dropped_paths(
            &worker.personal,
            &paths,
            Some(&cancel),
            |found, _| op.found(found),
        ) {
            Err(_) if op.cancelled() => return response(worker, Batch::default(), true),
            result => result?,
        };
        let entries = scan.files.into_iter().map(Into::into).collect();
        let batch = import_entries(&mut worker.personal, entries, mode, false, &mut op)?;
        response(worker, batch, op.cancelled())
    }

    pub fn import_picker(worker: &mut Client, app: &AppHandle, args: &V) -> Result<V> {
        let mode = parse_mode(args)?;
        #[cfg(desktop)]
        let entries = {
            let Some(files) = app.dialog().file().blocking_pick_files() else {
                return Ok(json!([]));
            };
            files
                .into_iter()
                .map(|file| {
                    let path = file.into_path()?;
                    Ok(PendingScanEntry {
                        name: path
                            .file_name()
                            .context("filename")?
                            .to_string_lossy()
                            .into_owned(),
                        path,
                        subfolder: None,
                        already_imported: false,
                    })
                })
                .collect::<Result<Vec<_>>>()?
        };
        #[cfg(desktop)]
        let mut op = Operation::begin(Some(app), "import", "importing", entries.len());
        #[cfg(target_os = "android")]
        let mut op = Operation::begin(Some(app), "import", "scanning", 0);
        #[cfg(target_os = "android")]
        let Some(PendingFolderScan { entries, .. }) =
            pick_documents(&worker.personal, app, false, &mut op)?
        else {
            return response(worker, Batch::default(), op.cancelled());
        };
        let batch = import_entries(&mut worker.personal, entries, mode, false, &mut op)?;
        response(worker, batch, op.cancelled())
    }

    #[cfg(all(test, desktop))]
    mod tests {
        use super::*;

        #[test]
        fn preview_counts_only_new_books_and_commit_reuses_exact_groups() -> Result<()> {
            let _serial = lock(&TEST_OP);
            let dir = tempfile::tempdir()?;
            let mut p = Partition::open(&dir.path().join("db"), "device")?;
            let root = dir.path().join("books");
            std::fs::create_dir_all(root.join("Fiction/More"))?;
            std::fs::create_dir_all(root.join("Poetry"))?;
            for name in [
                "Fiction/old.txt",
                "Fiction/a.txt",
                "Fiction/More/b.txt",
                "Poetry/c.txt",
                "Poetry/d.txt",
            ] {
                std::fs::write(root.join(name), format!("The story of {name}."))?;
            }
            ps_importer::import(&mut p, &root.join("Fiction/old.txt"), Mode::Link)?;
            p.save_group("reuse", "Fiction", 0)?;
            p.save_group("case", "poetry", 1)?;
            let mut tickets = Tickets::default();
            let mut op = Operation::begin(None, "scan", "scanning", 0);
            let preview = tickets.save(discover(&p, &root, &mut op)?);
            drop(op);
            assert_eq!(preview["alreadyImportedCount"], 1);
            assert_eq!(
                preview["subfolders"],
                json!([
                    {"name":"Fiction","count":2}, {"name":"Poetry","count":2}
                ])
            );
            let key = text(&preview, "scanId")?;
            let mut scan = tickets.take(key)?;
            assert!(tickets.take(key).is_err());
            scan.entries.retain(|e| !e.already_imported);
            let mut op = Operation::begin(None, "import", "importing", scan.entries.len());
            let batch = import_entries(&mut p, scan.entries, Mode::Link, true, &mut op)?;
            assert!(batch.failures.is_empty());
            assert_eq!(batch.ids.len(), 4);
            assert_eq!(p.pending_fts_count()?, 4);
            let groups = p.groups()?;
            assert_eq!(groups.len(), 3);
            assert_eq!(groups[0].id, "reuse");
            assert_eq!(groups[0].book_count, 2);
            assert_eq!(groups[1].book_count, 0);
            assert_eq!(groups[2].name, "Poetry");
            assert_eq!(groups[2].book_count, 2);
            Ok(())
        }

        #[test]
        fn scan_tickets_expire_in_creation_order() {
            let mut store = Tickets::default();
            let mut keys = Vec::new();
            for _ in 0..5 {
                let preview = store.save(PendingFolderScan {
                    root_path: None,
                    root_name: String::new(),
                    can_watch: false,
                    entries: vec![],
                    skipped: 0,
                    truncated: false,
                });
                keys.push(preview["scanId"].as_str().unwrap().to_owned());
            }
            assert!(store.take(&keys[0]).is_err());
            for key in &keys[1..] {
                assert!(store.take(key).is_ok());
            }
            assert!(store.order.is_empty());
        }

        #[test]
        fn mixed_drop_deduplicates_and_cancellation_prevents_first_import() -> Result<()> {
            let _serial = lock(&TEST_OP);
            let dir = tempfile::tempdir()?;
            let mut p = Partition::open(&dir.path().join("db"), "device")?;
            let root = dir.path().join("shelf");
            std::fs::create_dir(&root)?;
            let book = root.join("example.txt");
            std::fs::write(&book, "Example book")?;
            let other = dir.path().join("other.txt");
            std::fs::write(&other, "Other book")?;
            let files =
                ps_importer::expand_dropped_paths(&p, &[book, root, other], None, |_, _| {})?.files;
            assert_eq!(files.len(), 2);
            let mut op = Operation::begin(None, "import", "importing", 2);
            assert!(request_cancel());
            let entries = files.into_iter().map(Into::into).collect();
            let batch = import_entries(&mut p, entries, Mode::Copy, false, &mut op)?;
            assert!(batch.ids.is_empty());
            assert_eq!(p.pending_fts_count()?, 0);
            Ok(())
        }
    }
}

#[cfg(mobile)]
pub fn import_paths(_worker: &mut Client, _app: &AppHandle, _args: &V) -> Result<V> {
    anyhow::bail!("import_directory_unsupported")
}

#[cfg(target_os = "ios")]
pub fn scan_folder_preview(_worker: &mut Client, _app: &AppHandle) -> Result<V> {
    anyhow::bail!("import_directory_unsupported")
}

#[cfg(target_os = "ios")]
pub fn commit_folder_scan(_worker: &mut Client, _app: &AppHandle, _args: &V) -> Result<V> {
    anyhow::bail!("import_directory_unsupported")
}

#[cfg(target_os = "ios")]
pub fn import_picker(worker: &mut Client, app: &AppHandle, args: &V) -> Result<V> {
    let batch = native::pick(
        app,
        &mut worker.personal,
        false,
        args["mode"] == "link",
        None,
    )?;
    wake_fts_worker(app);
    worker.imported_books(&batch.ids, batch.failures)
}

#[cfg(all(test, desktop))]
static TEST_OP: Mutex<()> = Mutex::new(());

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn import_errors_preserve_specific_codes_and_classify_causes() {
        for (message, expected) in [
            ("invalid zip archive", "import_corrupt_archive"),
            ("No space left on device", "import_storage_full"),
            ("database is locked", "import_db_busy"),
            ("import_cancelled", "import_cancelled"),
            ("file changed during import", "import_file_changed"),
            ("no chapters", "import_no_readable_content"),
            ("import_drm_protected", "import_drm_protected"),
            ("permission denied", "import_permission_denied"),
            ("file too large", "import_file_too_large"),
            ("empty file", "import_empty_file"),
            ("unsupported format", "import_unsupported_format"),
        ] {
            assert_eq!(
                classify_import_error(&anyhow::anyhow!(message).context("file")),
                expected
            );
        }
        let error = anyhow::Error::new(io::Error::from(io::ErrorKind::StorageFull));
        assert_eq!(classify_import_error(&error), "import_storage_full");
    }

    #[test]
    fn repeated_wakes_share_one_worker_and_force_another_pass() -> Result<()> {
        use std::sync::mpsc;
        static RUNNING: AtomicBool = AtomicBool::new(false);
        static WAKE: AtomicBool = AtomicBool::new(false);
        let (started, passes) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let timeout = Duration::from_secs(5);
        let mut first = true;
        start_worker("test-library", &RUNNING, &WAKE, move || {
            let _ = started.send(thread::current().id());
            if first {
                first = false;
                let _ = wait.recv_timeout(timeout);
            }
        });
        let original = passes.recv_timeout(timeout)?;
        for _ in 0..8 {
            start_worker("test-library", &RUNNING, &WAKE, || {});
        }
        assert!(WAKE.load(Ordering::Acquire));
        release.send(())?;
        assert_eq!(passes.recv_timeout(timeout)?, original);
        assert_eq!(
            passes.recv_timeout(timeout),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
        assert!(!RUNNING.load(Ordering::Acquire));
        Ok(())
    }

    #[test]
    fn active_import_survives_concurrent_removal_and_clears_on_drop() -> Result<()> {
        let _serial = lock(&TEST_OP);
        let state = State::default();
        let _client = lock(&state.client);
        let _imports = lock(&state.imports);
        assert!(current_op_state()?.is_null());
        assert!(!request_cancel());
        let mut op = Operation::begin(None, "import", "scanning", 0);
        op.progress.total = 3;
        op.publish("importing");
        let snapshot = current_op_state()?;
        assert_eq!(snapshot["phase"], "importing");
        assert_eq!(snapshot["total"], 3);
        assert_eq!(snapshot["cancellable"], true);
        drop(Operation::begin(None, "remove", "removing", 1));
        assert_eq!(current_op_state()?, snapshot);
        op.progress.completed = 1;
        op.publish("importing");
        assert_eq!(current_op_state()?["completed"], 1);
        assert!(request_cancel());
        assert!(op.cancelled());
        drop(op);
        assert!(!request_cancel());
        assert!(current_op_state()?.is_null());
        Ok(())
    }

    fn remove(p: &mut Partition, account: Option<&mut Partition>, args: V) -> Result<V> {
        let request = RemovalRequest::parse(&args)?;
        let mut op = Operation::begin(None, "remove", "removing", request.book_ids.len());
        stage_removals(
            p,
            account,
            request,
            |uri| json!({"status": delete_regular_file(std::path::Path::new(uri), |_| Ok(false))}),
            || {},
            &mut op,
        )
    }

    #[test]
    fn release_is_copy_only_and_null_options_remove_even_quarantine() -> Result<()> {
        let _serial = lock(&TEST_OP);
        let legacy = RemovalRequest::parse(&json!({"bookIds": ["a", "b", "a"]}))?;
        assert_eq!(legacy.book_ids, ["a", "b"]);
        let defaults = legacy.options.unwrap_or_default();
        assert!(matches!(defaults.mode, Removal::RemoveEntry));
        assert!(!defaults.delete_disk_file);
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(&dir.path().join("db"), "device")?;
        let make = |p: &mut Partition, name: &str, mode| -> Result<String> {
            let path = dir.path().join(name);
            std::fs::write(&path, format!("Test book {name}"))?;
            ps_importer::import(p, &path, mode)
        };
        let copy = make(&mut p, "copy.txt", ps_importer::Mode::Copy)?;
        let link = make(&mut p, "link.txt", ps_importer::Mode::Link)?;
        let quarantined = make(&mut p, "bad.txt", ps_importer::Mode::Copy)?;
        p.db.execute(
            "INSERT INTO quarantine(book_id,reason) VALUES(?,'test')",
            [&quarantined],
        )?;
        let released = remove(
            &mut p,
            None,
            json!({
                "bookIds": [copy, link, copy, "missing"], "options":{"mode":"release_copy"}
            }),
        )?;
        assert_eq!(released["releasedBookIds"], json!([copy]));
        assert_eq!(released["failedBookIds"], json!([link, "missing"]));
        assert_eq!(
            released["failedDetails"][0]["reason"],
            "release_requires_copy"
        );
        assert_eq!(released["failedDetails"][1]["reason"], "book_not_found");
        assert_eq!(released["partial"], true);
        assert!(p.has_pending_purges()?);
        drain_purges(vec![(p.dir.clone(), "device".into())], |_| {
            panic!("personal sweep")
        });
        assert!(!p.has_pending_purges()?);
        assert!(p.db.query_row(
            "SELECT local_file_released FROM local_books WHERE id=?",
            [&copy],
            |r| r.get::<_, bool>(0)
        )?);
        let deleted = remove(
            &mut p,
            None,
            json!({"bookIds":[copy, quarantined, link], "options":null}),
        )?;
        assert_eq!(deleted["removedBookIds"], json!([copy, quarantined, link]));
        assert_eq!(deleted["diskFileResults"], json!([]));
        assert!(dir.path().join("link.txt").is_file());
        drain_purges(vec![(p.dir.clone(), "device".into())], |_| {
            panic!("personal sweep")
        });
        assert!(!p.has_pending_purges()?);
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM local_books", [], |r| r
                .get::<_, usize>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn disk_deletion_revalidates_and_never_follows_account_bindings() -> Result<()> {
        let _serial = lock(&TEST_OP);
        let dir = tempfile::tempdir()?;
        let mut personal = Partition::open(&dir.path().join("db"), "device")?;
        let mut account = Partition::open(&dir.path().join("account"), "acct:test")?;
        let path = dir.path().join("present.txt");
        let missing = dir.path().join("missing.txt");
        let protected = dir.path().join("protected.txt");
        std::fs::write(&path, "First book")?;
        std::fs::write(&missing, "Second book")?;
        std::fs::write(&protected, "Account file")?;
        let first = ps_importer::import(&mut personal, &path, ps_importer::Mode::Link)?;
        let second = ps_importer::import(&mut personal, &missing, ps_importer::Mode::Link)?;
        std::fs::remove_file(&missing)?;
        account.db.execute_batch("INSERT INTO local_books(id,source_kind,stable_identity,title,format,storage_mode,created_at)
            VALUES('offline','reading_book','offline','Offline','TXT','link',1)")?;
        account.db.execute(
            "INSERT INTO file_bindings(book_id,uri,fingerprint) VALUES('offline',?,'test')",
            [protected.to_str().unwrap()],
        )?;
        let result = remove(
            &mut personal,
            Some(&mut account),
            json!({
                "bookIds":[first,"offline",second], "options":{"mode":"delete_with_file"}
            }),
        )?;
        assert_eq!(result["removedBookIds"], json!([first, "offline", second]));
        assert_eq!(result["diskFileResults"][0]["status"], "deleted");
        assert_eq!(result["diskFileResults"][1]["status"], "not_found");
        assert_eq!(result["diskFileResults"].as_array().unwrap().len(), 2);
        assert!(!path.exists() && protected.exists());
        assert_eq!(regular_file(dir.path()), Err("unsupported"));
        #[cfg(unix)]
        {
            let symlink = dir.path().join("linked.txt");
            std::os::unix::fs::symlink(&protected, &symlink)?;
            assert_eq!(regular_file(&symlink), Err("unsupported"));
            assert!(protected.is_file());
        }
        assert_eq!(
            regular_file(std::path::Path::new("relative")),
            Err("unsupported")
        );
        drain_purges(
            vec![
                (personal.dir.clone(), "device".into()),
                (account.dir.clone(), account.scope.clone()),
            ],
            |_| panic!("unexpected checkpoint contention"),
        );
        assert!(!personal.has_pending_purges()? && !account.has_pending_purges()?);
        Ok(())
    }

    #[test]
    fn pinned_account_reader_schedules_cleanup_after_the_last_purge() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut account = Partition::open(dir.path(), "acct:test")?;
        account.db.execute_batch(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('offline','reading_book','offline','Offline','TXT',1)",
        )?;
        let staged = account.stage_remove_books(&["offline"], RemoveMode::RemoveEntry)?;
        assert_eq!(staged.len(), 1);

        let reader = attach(&account.dir, &account.scope)?;
        let snapshot = reader.db.unchecked_transaction()?;
        let count = "SELECT count(*) FROM local_books WHERE id='offline'";
        assert_eq!(
            snapshot.query_row(count, [], |row| row.get::<_, i64>(0))?,
            1
        );

        let mut sweeps = 0;
        drain_purges(vec![(account.dir.clone(), account.scope.clone())], |p| {
            assert_eq!(p.scope, account.scope);
            assert_eq!(p.dir, account.dir);
            sweeps += 1;
        });
        assert_eq!(sweeps, 1);
        assert!(!account.has_pending_purges()?);
        // An unrelated wake on an empty queue must not schedule another sweep.
        drain_purges(vec![(account.dir.clone(), account.scope.clone())], |_| {
            panic!("duplicate sweep")
        });
        assert_eq!(
            account
                .db
                .query_row(count, [], |row| row.get::<_, i64>(0))?,
            0
        );
        snapshot.rollback()?;
        assert!(!account_checkpoint_pending(&account));
        Ok(())
    }

    #[test]
    fn active_partition_counts_and_logout_follow_the_index_worker() -> Result<()> {
        let root = tempfile::tempdir()?;
        let personal = Partition::open(&root.path().join("personal"), "device")?;
        let account = Partition::open(&root.path().join("account"), "acct:test")?;
        for (p, kind) in [(&personal, "local"), (&account, "reading_book")] {
            p.db.execute("INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,enrolled)
                          VALUES('b',?,'b','Book','TXT',0,1)", [kind])?;
            p.db.execute_batch(
                r#"INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
                                VALUES('a','b',0,'chapter','a',1,'["needle"]')"#,
            )?;
            p.queue_deferred_fts("b")?;
        }
        let epoch = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let targets = [
            FtsTarget::personal(&personal.dir),
            FtsTarget {
                dir: account.dir.clone(),
                scope: account.scope.clone(),
                epoch: Some(epoch.clone()),
            },
        ];
        assert_eq!(fts_status(&personal, Some(&account))?["pendingBooks"], 2);
        let mut reports = Vec::new();
        index_books(
            &targets,
            |n, running| reports.push((n, running)),
            thread::sleep,
        )?;
        assert_eq!(reports.first(), Some(&(2, true)));
        assert_eq!(reports.last(), Some(&(0, false)));
        assert_eq!(fts_status(&personal, Some(&account))?["pendingBooks"], 0);
        for p in [&personal, &account] {
            assert_eq!(p.search(None, "needle")?.len(), 1);
        }

        account.queue_deferred_fts("b")?;
        index_books(
            &targets,
            |_, running| {
                if running {
                    epoch.fetch_add(1, Ordering::SeqCst);
                }
            },
            thread::sleep,
        )?;
        assert_eq!(fts_status(&personal, None)?["pendingBooks"], 0);
        assert_eq!(account.pending_fts_count()?, 1);
        // A new login receives its own epoch. A denial before the next
        // write must discard this job, without indexing any new text.
        account.record_denied_book("b", None, "taken_down")?;
        let next = FtsTarget {
            dir: account.dir.clone(),
            scope: account.scope.clone(),
            epoch: Some(Arc::default()),
        };
        index_books(&[next], |_, _| {}, thread::sleep)?;
        assert_eq!(account.pending_fts_count()?, 0);
        assert!(account.search(None, "needle")?.is_empty());
        Ok(())
    }

    #[test]
    fn exhausted_fts_attempts_retry_once_without_a_new_wake() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = Partition::open(dir.path(), "device")?;
        p.db.execute_batch(
            r#"INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
               VALUES('b','local','b','Book','TXT',0);
               INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
               VALUES('a','b',0,'chapter','a',1,'["needle"]')"#,
        )?;
        assert_eq!(ps_db::content::compact_book_content(&p.db, "b")?, 1);
        p.queue_deferred_fts("b")?;
        let mut blocker = Some(rusqlite::Transaction::new_unchecked(
            &p.db,
            rusqlite::TransactionBehavior::Immediate,
        )?);
        let mut reports = Vec::new();
        index_books(
            &[FtsTarget::personal(dir.path())],
            |n, active| reports.push((n, active)),
            |delay| {
                assert_eq!(delay, Duration::from_millis(250));
                blocker.take().unwrap().commit().unwrap();
            },
        )?;
        assert!(blocker.is_none());
        assert_eq!(reports, [(1, true), (1, true), (0, false)]);
        assert_eq!(p.pending_fts_count()?, 0);
        assert_eq!(p.search(None, "needle")?.len(), 1);
        Ok(())
    }

    #[test]
    fn queued_search_survives_reopen_and_reports_final_count() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = dir.path().join("queued.txt");
        std::fs::write(&path, "An unindexed paragraph")?;
        ps_importer::import_with_options(
            &mut p,
            &path,
            ps_importer::ImportOptions {
                mode: ps_importer::Mode::Copy,
                explicit: true,
                defer_fts: true,
            },
        )?;
        assert_eq!(fts_status(&p, None)?["pendingBooks"], 1);
        drop(p);
        let mut reports = Vec::new();
        index_books(
            &[FtsTarget::personal(dir.path())],
            |n, active| reports.push((n, active)),
            thread::sleep,
        )?;
        assert_eq!(reports.first(), Some(&(1, true)));
        assert_eq!(reports.last(), Some(&(0, false)));
        assert_eq!(attach(dir.path(), "device")?.pending_fts_count()?, 0);
        Ok(())
    }
}
