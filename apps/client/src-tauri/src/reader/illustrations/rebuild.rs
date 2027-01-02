//! Only queue identities. Resolve permissions, versions and the original on the
//! worker connection when the job runs. A restart rediscovers stale generations
//! on open. Never persist a "done" bit independently of the import transaction.
use super::*;
use ps_importer::EpubUpgrade;
use std::sync::{LazyLock, mpsc};
use std::time::Duration;

type UpgradeKey = (PathBuf, String);
#[derive(Clone, Copy)]
enum UpgradeOutcome {
    Skipped,
    Committed,
    SourceRequired,
    Failed,
}
type Waiter = mpsc::Sender<UpgradeOutcome>;
static ACTIVE: LazyLock<Mutex<HashMap<UpgradeKey, Vec<Waiter>>>> = LazyLock::new(Default::default);
fn upgraded(book: &str, index: usize) {
    use tauri::Emitter;
    if let Some(app) = UPGRADE_APP.get() {
        let _ = app.emit(
            "ps-book-upgraded",
            json!({"bookId":book,"chapterIndices":[index]}),
        );
    }
}

struct Active(UpgradeKey, UpgradeOutcome);
impl Active {
    fn start(p: &Partition, book: &str, wait: Option<Waiter>) -> Option<Self> {
        let key = (p.dir.clone(), book.to_owned());
        let mut active = ACTIVE.lock().unwrap();
        if let Some(listeners) = active.get_mut(&key) {
            listeners.extend(wait);
            return None;
        }
        active.insert(key.clone(), Vec::new());
        Some(Self(key, UpgradeOutcome::Failed))
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        for waiter in ACTIVE.lock().unwrap().remove(&self.0).unwrap_or_default() {
            let _ = waiter.send(self.1);
        }
    }
}

#[cfg(all(test, desktop))]
pub(in crate::reader) fn wait_for_upgrade(p: &Partition, book: &str) {
    for _ in 0..500 {
        if !ACTIVE
            .lock()
            .unwrap()
            .contains_key(&(p.dir.clone(), book.to_owned()))
        {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("background EPUB upgrade did not finish");
}

const SOURCE_REQUIRED: &str =
    "找不到可用的原书文件，暂时无法重新解析。已保留原内容和笔记，请重新关联原书后重试。";

fn report(book: &str, status: &str, message: &str) {
    use tauri::Emitter;
    if let Some(app) = UPGRADE_APP.get() {
        let _ = app.emit(
            "ps-book-rebuild-status",
            json!({"bookId":book,"status":status,"message":message}),
        );
    }
}

struct Job {
    active: Active,
    chapter: Option<u64>,
    #[cfg(target_os = "android")]
    app: AppHandle,
}

// Opening many books must not start an unbounded number of EPUB parsers.
// Backpressure defers detection to a subsequent open without blocking reading.
static WORKER: Mutex<Option<mpsc::SyncSender<Job>>> = Mutex::new(None);

pub(in crate::reader) fn schedule(
    p: &Partition,
    book: &str,
    chapter: Option<u64>,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<()> {
    ensure!(p.scope == "device");
    let Some(active) = Active::start(p, book, None) else {
        return Ok(());
    };
    let mut worker = WORKER.lock().unwrap();
    if worker.is_none() {
        let (send, receive) = mpsc::sync_channel::<Job>(32);
        std::thread::Builder::new()
            .name("epub-rebuild".into())
            .spawn(move || {
                for job in receive {
                    // A malformed archive must not strand other books or their waiters.
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| job.run()));
                }
            })?;
        *worker = Some(send);
    }
    let job = Job {
        active,
        chapter,
        #[cfg(target_os = "android")]
        app: app.clone(),
    };
    if let Err(err) = worker.as_ref().unwrap().try_send(job) {
        if matches!(err, mpsc::TrySendError::Disconnected(_)) {
            *worker = None;
        }
        report(book, "deferred", "稍后再试，已保留原内容和笔记。");
        bail!("EPUB rebuild deferred");
    }
    Ok(())
}

impl Job {
    fn run(mut self) {
        let (dir, book) = &self.active.0;
        // The importer handles busy snapshots inside its own transaction.
        // Also cover contention during attach and version inspection.
        for delay in [0, 40, 160] {
            if delay != 0 {
                std::thread::sleep(Duration::from_millis(delay));
            }
            let result = Partition::attach_worker(dir, "device").and_then(|p| {
                p.db.busy_timeout(Duration::from_millis(10))?;
                run_upgrade(
                    &p,
                    book,
                    self.chapter,
                    false,
                    #[cfg(target_os = "android")]
                    &self.app,
                )
            });
            match result {
                Ok(outcome) => {
                    self.active.1 = outcome;
                    return;
                }
                Err(error)
                    if matches!(
                        error
                            .downcast_ref::<rusqlite::Error>()
                            .and_then(|e| e.sqlite_error_code()),
                        Some(
                            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                        )
                    ) =>
                {
                    continue;
                }
                Err(_) => break,
            }
        }
        report(
            book,
            "retryable",
            "重新解析失败，已保留原内容和笔记。可手动重试。",
        );
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Plan {
    Current,
    Incremental,
    Repair,
}

pub(super) fn plan(db: &rusqlite::Connection, book: &str) -> Result<Plan> {
    // The importer owns the 5/3/2 version gates, link counts and per-chapter
    // digests. Its finish_generation also certifies the publisher manifest.
    let columns = slot_columns(db)?;
    if !columns.contains("classifier_version")
        || !columns.contains("placement")
        || EpubUpgrade::needed(db, book)?
    {
        return Ok(Plan::Incremental);
    }
    // Older databases can contain untyped values that evade numeric SQL
    // comparisons. Never convert an invalid inline anchor to a block figure.
    let damaged: bool = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM spine_items s WHERE s.book_id=?1 AND (
           typeof(s.content_version)<>'integer' OR EXISTS(
             SELECT 1 FROM spine_image_slots x WHERE x.spine_id=s.id AND (
               typeof(x.classifier_version)<>'integer' OR
               ((x.kind IN ('glyph','inline','note-icon')
                OR (x.kind='formula' AND coalesce(x.placement,'inline')<>'block'))
                AND (typeof(x.offset_utf16)<>'integer' OR x.offset_utf16<0))))))
         OR NOT EXISTS(SELECT 1 FROM publisher_books WHERE book_id=?1
           AND CASE WHEN json_valid(manifest) THEN json_extract(manifest,'$._flow')
           IN ('restored','no_styles','partial_unavailable') END)",
        )?
        .query_row([book], |r| r.get(0))?;
    Ok(if damaged { Plan::Repair } else { Plan::Current })
}

fn run_upgrade(
    p: &Partition,
    book: &str,
    chapter: Option<u64>,
    manual: bool,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<UpgradeOutcome> {
    ensure!(p.scope == "device");
    let mode = plan(&p.db, book)?;
    if !manual && mode == Plan::Current && repair_candidate(p, book, chapter)?.is_none() {
        return Ok(UpgradeOutcome::Skipped);
    }
    let binding = p.db.query_row(
        "SELECT f.uri,b.storage_mode='copy' FROM file_bindings f JOIN local_books b ON b.id=f.book_id
         WHERE b.id=? AND b.status!='taken_down' AND b.availability='ready' AND b.local_file_released=0
           AND f.status='ready' AND f.fingerprint=b.stable_identity",
        [book], |r| Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?)),
    ).optional()?;
    let mut file = binding.and_then(|(uri, copy)| {
        open_archive(
            #[cfg(target_os = "android")]
            app,
            &p.dir,
            &uri,
            copy,
        )
        .ok()
    });
    if file.is_some() {
        positions::guard_reflow(&p.db)?;
        report(book, "running", "正在重新解析排版与注释。");
    }
    let notify = |i| upgraded(book, i);
    let outcome = if let Some(file) = file.as_mut()
        && (manual || mode != Plan::Incremental)
    {
        EpubUpgrade::reparse(p, book, file, notify)?
    } else {
        // Recheck under the importer's transaction. None persists only the
        // source_required job, never an empty replacement for the old book.
        EpubUpgrade::run(
            p,
            book,
            file.as_mut(),
            chapter.and_then(|i| i.try_into().ok()),
            notify,
        )?
    };
    if outcome == EpubUpgrade::SourceRequired || file.is_none() {
        report(book, "source_required", SOURCE_REQUIRED);
        return Ok(UpgradeOutcome::SourceRequired);
    }
    if outcome == EpubUpgrade::Current {
        report(book, "current", "排版与注释已是最新。");
        return Ok(UpgradeOutcome::Skipped);
    }
    // Only post-commit events invalidate the reader's immutable loaders.
    if p.is_book_fts_pending(book).unwrap_or(true)
        && let Some(app) = UPGRADE_APP.get()
    {
        crate::library_ops::wake_fts_worker(app);
    }
    report(book, "rebuilt", "排版与注释已更新。");
    Ok(UpgradeOutcome::Committed)
}

pub(super) fn manual(p: &Partition, book: &str) -> Result<()> {
    ensure!(p.scope == "device");
    loop {
        let (send, recv) = mpsc::channel();
        let outcome = if let Some(mut active) = Active::start(p, book, Some(send)) {
            let worker = Partition::attach(&p.dir, "device")?;
            let result = run_upgrade(
                &worker,
                book,
                None,
                true,
                #[cfg(target_os = "android")]
                crate::library_ops::READER_APP
                    .get()
                    .context("reader unavailable")?,
            );
            if result.is_err() {
                report(
                    book,
                    "retryable",
                    "重新解析失败，已保留原内容和笔记。可手动重试。",
                );
            }
            active.1 = result?;
            active.1
        } else {
            recv.recv()?
        };
        match outcome {
            UpgradeOutcome::Committed => return Ok(()),
            UpgradeOutcome::Skipped => continue,
            UpgradeOutcome::SourceRequired => bail!(SOURCE_REQUIRED),
            UpgradeOutcome::Failed => bail!("background EPUB upgrade failed"),
        }
    }
}

#[cfg(all(test, desktop))]
#[test]
fn background_and_manual_upgrades_share_a_book_guard() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    let mut task = Active::start(&p, "a", None).unwrap();
    let (send, receive) = mpsc::channel();
    assert!(Active::start(&p, "a", Some(send)).is_none());
    assert!(Active::start(&p, "b", None).is_some());
    assert!(matches!(receive.try_recv(), Err(mpsc::TryRecvError::Empty)));
    task.1 = UpgradeOutcome::Committed;
    drop(task);
    assert!(matches!(receive.try_recv()?, UpgradeOutcome::Committed));
    assert!(Active::start(&p, "a", None).is_some());
    Ok(())
}
