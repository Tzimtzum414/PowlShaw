//! Only queue identities. Resolve permissions, versions and the original on the
//! worker connection when the job runs. The first open also starts one paged
//! pass over the library. Only the import transaction certifies a generation.
use super::*;
use ps_importer::{EPUB_SEMANTIC_VERSION, EpubUpgrade};
use std::collections::HashSet;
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
    fn start(dir: &Path, book: &str, wait: Option<Waiter>) -> Option<Self> {
        let key = (dir.to_owned(), book.to_owned());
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
        let waiters = ACTIVE.lock().unwrap().remove(&self.0).unwrap_or_default();
        for waiter in waiters {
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
    let Some(active) = Active::start(&p.dir, book, None) else {
        return Ok(());
    };
    let mut worker = WORKER.lock().unwrap();
    if worker.is_none() {
        let (send, receive) = mpsc::sync_channel::<Job>(32);
        std::thread::Builder::new()
            .name("epub-rebuild".into())
            .spawn(move || work(receive))?;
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

const BATCH_SIZE: usize = 4;

// Keep the sweep out of the 32 open slots. In particular, a book in a batch
// has no Active guard yet, so opening it can jump ahead of the entire batch.
struct Sweep {
    dir: PathBuf,
    first: String,
    after: String,
    pending: VecDeque<String>,
    #[cfg(target_os = "android")]
    app: AppHandle,
}

fn batch(db: &rusqlite::Connection, after: &str, first: &str) -> Result<VecDeque<String>> {
    let mut stmt = db.prepare(
        "SELECT b.id FROM local_books b
         LEFT JOIN reader_catalog_state c ON c.book_id=b.id
         WHERE b.id>?1 AND b.id<>?2 AND b.source_kind='local'
           AND b.status!='taken_down' AND b.availability='ready' AND b.local_file_released=0
           AND b.format IN ('EPUB','FIXED_EPUB')
           AND (b.semantic_version<?3 OR coalesce(c.catalog_version,0)<1)
         ORDER BY b.id LIMIT ?4",
    )?;
    Ok(stmt
        .query_map(
            params![after, first, EPUB_SEMANTIC_VERSION, BATCH_SIZE],
            |r| r.get(0),
        )?
        .collect::<rusqlite::Result<_>>()?)
}

impl Sweep {
    fn new(job: &Job) -> Self {
        let (dir, book) = &job.active.0;
        Self {
            dir: dir.clone(),
            first: book.clone(),
            after: String::new(),
            pending: VecDeque::new(),
            #[cfg(target_os = "android")]
            app: job.app.clone(),
        }
    }

    fn step(&mut self) -> Result<bool> {
        if self.pending.is_empty() {
            self.pending = with_worker(&self.dir, |p| batch(&p.db, &self.after, &self.first))?;
            let Some(last) = self.pending.back() else {
                return Ok(false);
            };
            self.after.clone_from(last);
            // Check the open queue again after the database read.
            return Ok(true);
        }
        if let Some(book) = self.pending.pop_front()
            && let Some(active) = Active::start(&self.dir, &book, None)
        {
            Job {
                active,
                chapter: None,
                #[cfg(target_os = "android")]
                app: self.app.clone(),
            }
            .run();
        }
        Ok(true)
    }
}

fn work(opens: mpsc::Receiver<Job>) {
    let mut started = HashSet::new();
    let mut sweeps = VecDeque::<Sweep>::new();
    loop {
        let job = if let Some(sweep) = sweeps.front_mut() {
            match opens.recv_timeout(Duration::from_millis(150)) {
                Ok(job) => job,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    match sweep.step() {
                        Ok(true) => continue,
                        Ok(false) => {}
                        Err(_) => {
                            // After busy retries, let a later open restart the scan.
                            started.remove(&sweep.dir);
                        }
                    }
                    sweeps.pop_front();
                    continue;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        } else {
            let Ok(job) = opens.recv() else { break };
            job
        };
        let (dir, book) = &job.active.0;
        if started.insert(dir.clone()) {
            sweeps.push_back(Sweep::new(&job));
        } else if let Some(sweep) = sweeps.iter_mut().find(|s| &s.dir == dir) {
            sweep.pending.retain(|id| id != book);
        }
        job.run();
    }
}

fn with_worker<T>(dir: &Path, mut run: impl FnMut(&Partition) -> Result<T>) -> Result<T> {
    // Import retries its own transaction. Cover attach, scanning and plan reads too.
    let mut delays = [40, 160].into_iter();
    loop {
        let result = Partition::attach_worker(dir, "device").and_then(|p| {
            p.db.busy_timeout(Duration::from_millis(10))?;
            run(&p)
        });
        if let Err(error) = &result
            && matches!(
                error
                    .downcast_ref::<rusqlite::Error>()
                    .and_then(|e| e.sqlite_error_code()),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            )
            && let Some(ms) = delays.next()
        {
            std::thread::sleep(Duration::from_millis(ms));
            continue;
        }
        return result;
    }
}

impl Job {
    fn run(mut self) {
        let (dir, book) = &self.active.0;
        // A malformed archive must not strand other books or their waiters.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            with_worker(dir, |p| {
                run_upgrade(
                    p,
                    book,
                    self.chapter,
                    false,
                    #[cfg(target_os = "android")]
                    &self.app,
                )
                .inspect_err(|_| reset_repair(p, book))
            })
        }));
        if let Ok(Ok(outcome)) = result {
            self.active.1 = outcome;
        } else {
            report(
                book,
                "retryable",
                "重新解析失败，已保留原内容和笔记。可手动重试。",
            );
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Plan {
    Current,
    Incremental,
    Repair,
}

pub(super) fn plan(db: &rusqlite::Connection, book: &str) -> Result<Plan> {
    // The importer checks semantics, catalog, links and chapter digests again
    // inside its transaction. A sweep candidate may already have been repaired.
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

// Each attempt has its own connection. The importer replaces the pending row
// only on paragraph changes. An older pending row (even in the same second)
// must not make a title-only upgrade wake the indexer. This marker rolls back
// with the import, unlike a connection-wide update hook.
fn watch_fts(db: &rusqlite::Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TEMP TABLE rebuilt_fts(book_id TEXT PRIMARY KEY);
         CREATE TEMP TRIGGER watch_rebuilt_fts AFTER INSERT ON main.pending_fts_index
         BEGIN INSERT OR IGNORE INTO rebuilt_fts VALUES(new.book_id); END;",
    )?;
    Ok(())
}

fn fts_requeued(db: &rusqlite::Connection, book: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM temp.rebuilt_fts
         JOIN main.pending_fts_index USING(book_id) WHERE book_id=?1)",
        [book],
        |r| r.get(0),
    )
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
    if !manual && mode == Plan::Current {
        // A forced repair on current stamps may have been waiting for relink.
        // Only resume it for the generation that actually requested the file.
        let pending: bool = p.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM jobs j JOIN local_books b ON b.id=j.root_ref
             WHERE j.id='epub-upgrade:'||?1 AND b.id=?1 AND j.kind='migrate'
               AND j.phase='source_required' AND j.generation=b.semantic_generation)",
            [book],
            |r| r.get(0),
        )?;
        if !pending && repair_candidate(p, book, chapter)?.is_none() {
            return Ok(UpgradeOutcome::Skipped);
        }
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
        watch_fts(&p.db)?;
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
    let missing_repair = file.is_none() && (manual || mode != Plan::Incremental);
    if outcome == EpubUpgrade::Current && missing_repair {
        // A forced repair can have fully current stamps. The importer's
        // automatic plan then leaves no job, but relinking is still required.
        p.db.execute(
            "INSERT INTO jobs(id,kind,root_ref,generation,phase)
             SELECT 'epub-upgrade:'||id,'migrate',id,semantic_generation,'source_required'
             FROM local_books WHERE id=? AND source_kind='local'
               AND status!='taken_down' AND availability='ready' AND local_file_released=0
               AND format IN ('EPUB','FIXED_EPUB')
             ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,phase=excluded.phase
             WHERE jobs.generation<>excluded.generation OR jobs.phase<>excluded.phase",
            [book],
        )?;
    }
    if outcome == EpubUpgrade::SourceRequired || missing_repair {
        report(book, "source_required", SOURCE_REQUIRED);
        return Ok(UpgradeOutcome::SourceRequired);
    }
    if outcome == EpubUpgrade::Current {
        report(book, "current", "排版与注释已是最新。");
        return Ok(UpgradeOutcome::Skipped);
    }
    // Only post-commit events invalidate the reader's immutable loaders.
    if let Some(app) = UPGRADE_APP.get()
        && fts_requeued(&p.db, book).unwrap_or(false)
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
        let outcome = if let Some(mut active) = Active::start(&p.dir, book, Some(send)) {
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
    let mut task = Active::start(&p.dir, "a", None).unwrap();
    let (send, receive) = mpsc::channel();
    let dir = &p.dir;
    std::thread::scope(|scope| {
        scope.spawn(move || assert!(Active::start(dir, "a", Some(send)).is_none()));
    });
    assert!(Active::start(&p.dir, "b", None).is_some());
    assert!(matches!(receive.try_recv(), Err(mpsc::TryRecvError::Empty)));
    task.1 = UpgradeOutcome::Committed;
    drop(task);
    assert!(matches!(receive.try_recv()?, UpgradeOutcome::Committed));
    assert!(Active::start(&p.dir, "a", None).is_some());
    Ok(())
}

#[test]
fn batches_page_past_old_books_without_reselecting_the_open_book() -> Result<()> {
    let db = rusqlite::Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE local_books(id TEXT PRIMARY KEY,semantic_version,source_kind,
            status,availability,local_file_released,format);
         CREATE TABLE reader_catalog_state(book_id TEXT PRIMARY KEY,catalog_version);
         INSERT INTO local_books VALUES
            ('a',3,'local','ready','ready',0,'EPUB'),
            ('b',4,'local','ready','ready',0,'EPUB'),
            ('c',4,'local','ready','ready',0,'FIXED_EPUB'),
            ('d',4,'local','ready','ready',0,'EPUB'),
            ('e',3,'local','ready','ready',0,'EPUB'),
            ('f',3,'local','ready','ready',0,'EPUB'),
            ('g',3,'local','ready','ready',0,'EPUB'),
            ('h',0,'local','taken_down','ready',0,'EPUB'),
            ('i',0,'local','ready','ready',1,'EPUB'),
            ('j',0,'local','ready','missing',0,'EPUB'),
            ('k',0,'local','ready','ready',0,'TXT'),
            ('l',0,'remote','ready','ready',0,'EPUB');
         INSERT INTO reader_catalog_state VALUES('a',1),('b',1),('c',0);",
    )?;
    let page = batch(&db, "", "e")?;
    assert_eq!(page, ["a", "c", "d", "f"]);
    assert_eq!(batch(&db, page.back().unwrap(), "e")?, ["g"]);
    assert!(batch(&db, "g", "e")?.is_empty());
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn opening_a_prefetched_book_claims_it_before_the_sweep() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = test_client(root.path())?;
    let path = root.path().join("prefetched.epub");
    write_gallery_fixture(&path)?;
    let p = &mut c.personal;
    let book = ps_importer::import(p, &path, ps_importer::Mode::Copy)?;
    p.db.execute(
        "UPDATE local_books SET semantic_version=3 WHERE id=?",
        [&book],
    )?;
    let mut sweep = Sweep::new(&Job {
        active: Active::start(&p.dir, "already-open", None).unwrap(),
        chapter: None,
    });
    assert!(sweep.step()?);
    assert_eq!(sweep.pending.front(), Some(&book));
    let open = Job {
        active: Active::start(&p.dir, &book, None).expect("prefetch must not lock the book"),
        chapter: Some(0),
    };
    let (send, receive) = mpsc::channel();
    assert!(Active::start(&p.dir, &book, Some(send)).is_none());
    assert!(sweep.step()?);
    assert!(needs_upgrade(&p.db, &book)?);
    open.run();
    assert!(matches!(receive.try_recv()?, UpgradeOutcome::Committed));
    assert!(!needs_upgrade(&p.db, &book)?);
    assert!(!sweep.step()?);
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn retry_busy_snapshots_but_stop_on_other_errors() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    let mut attempts = 0;
    with_worker(&p.dir, |_| {
        attempts += 1;
        if attempts < 3 {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
                None,
            )
            .into());
        }
        Ok(())
    })?;
    assert_eq!(attempts, 3);
    let failed: Result<()> = with_worker(&p.dir, |_| {
        attempts += 1;
        bail!("bad archive")
    });
    assert!(failed.is_err());
    assert_eq!(attempts, 4);
    Ok(())
}

#[test]
fn only_a_committed_requeue_wakes_fts() -> Result<()> {
    let db = rusqlite::Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE pending_fts_index(book_id TEXT PRIMARY KEY);
         INSERT INTO pending_fts_index VALUES('b');",
    )?;
    watch_fts(&db)?;
    assert!(!fts_requeued(&db, "b")?);
    let replace = "INSERT OR REPLACE INTO pending_fts_index VALUES('b')";
    let tx = db.unchecked_transaction()?;
    tx.execute(replace, [])?;
    tx.rollback()?;
    assert!(!fts_requeued(&db, "b")?);
    db.execute(replace, [])?;
    assert!(fts_requeued(&db, "b")?);
    assert!(!fts_requeued(&db, "other")?);
    Ok(())
}
