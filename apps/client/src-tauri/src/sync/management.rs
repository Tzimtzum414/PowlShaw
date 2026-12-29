use crate::commands::{get, id, now, set};
use anyhow::{Context, Result, ensure};
use ps_sync_byos::{
    Cloud, CloudObjectMissing, Journal, SyncCancelled, SyncControl, SyncPhase, SyncProgressUpdate,
    originals::{self, ChunkTransferParams},
};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use std::{
    collections::HashSet,
    path::Path,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

static ACTIVE_CANCEL: OnceLock<Mutex<Option<Arc<AtomicBool>>>> = OnceLock::new();

const HISTORY_KEY: &str = "byos_sync_history";
const AUDIT_KEY: &str = "byos_last_audit";
const HISTORY_LIMIT: usize = 30;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

pub struct ActiveSyncGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for ActiveSyncGuard {
    fn drop(&mut self) {
        let Some(active) = ACTIVE_CANCEL.get() else {
            return;
        };
        let mut current = recover_lock(active);
        if current
            .as_ref()
            .is_some_and(|active_flag| Arc::ptr_eq(active_flag, &self.flag))
        {
            *current = None;
        }
    }
}

#[derive(Default)]
struct ProgressThrottle {
    last_phase: Option<SyncPhase>,
    last_emit: Option<Instant>,
}

fn recover_lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn active_cancel() -> &'static Mutex<Option<Arc<AtomicBool>>> {
    ACTIVE_CANCEL.get_or_init(|| Mutex::new(None))
}

fn is_terminal(phase: SyncPhase) -> bool {
    matches!(phase, SyncPhase::Completed | SyncPhase::Cancelled)
}

fn should_emit(throttle: &mut ProgressThrottle, update: &SyncProgressUpdate) -> bool {
    let phase_changed = throttle.last_phase != Some(update.phase);
    let terminal = is_terminal(update.phase);
    let interval_elapsed = throttle
        .last_emit
        .is_none_or(|last_emit| last_emit.elapsed() >= PROGRESS_INTERVAL);
    let emit = phase_changed || terminal || interval_elapsed;
    if emit {
        throttle.last_phase = Some(update.phase);
        throttle.last_emit = Some(Instant::now());
    }
    emit
}

pub fn begin_sync_control(app: &AppHandle) -> (ActiveSyncGuard, SyncControl) {
    let flag = Arc::new(AtomicBool::new(false));
    *recover_lock(active_cancel()) = Some(Arc::clone(&flag));

    let app = app.clone();
    let throttle = Arc::new(Mutex::new(ProgressThrottle::default()));
    let progress = Arc::new(move |update: SyncProgressUpdate| {
        if should_emit(&mut recover_lock(&throttle), &update) {
            let _ = app.emit_to("main", "ps-byos-sync-progress", &update);
        }
    });
    let control = SyncControl {
        cancel: Arc::clone(&flag),
        progress: Some(progress),
    };
    (ActiveSyncGuard { flag }, control)
}

pub fn cancel_active() -> Result<V> {
    let cancelled = ACTIVE_CANCEL
        .get()
        .map(recover_lock)
        .and_then(|active| {
            active.as_ref().map(|flag| {
                flag.store(true, Ordering::Release);
                true
            })
        })
        .unwrap_or(false);
    Ok(json!({ "cancelled": cancelled }))
}

pub const DEFAULT_AUTO_SYNC_MODE: &str = "smart";
pub const DEFAULT_SYNC_CONCURRENCY: u8 = 3;

pub fn validate_auto_sync_mode(raw: &str) -> Result<&'static str> {
    match raw {
        "off" => Ok("off"),
        "launch" => Ok("launch"),
        "smart" => Ok("smart"),
        _ => anyhow::bail!("invalid auto sync mode"),
    }
}

pub fn clamp_concurrency(n: u64) -> u8 {
    n.clamp(1, 4) as u8
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncHistoryEntry {
    pub id: String,
    pub started_at: String,
    pub finished_at: String,
    pub duration_ms: u64,
    pub trigger: String,
    pub outcome: String,
    pub uploaded_books: usize,
    pub downloaded_books: usize,
    pub bytes_transferred: u64,
    pub conflicts_count: usize,
    pub omitted_count: usize,
    pub error_summary: Option<String>,
}

pub fn sanitize_error_summary(error: &anyhow::Error) -> String {
    if error.is::<SyncCancelled>() {
        return "已取消同步".into();
    }
    if error.is::<CloudObjectMissing>() {
        return "云端文件缺失".into();
    }

    let detail = error
        .chain()
        .map(|cause| cause.to_string().to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    if detail.contains("401") || detail.contains("unauthorized") {
        "云端认证失败".into()
    } else if detail.contains("403") || detail.contains("forbidden") {
        "云端权限不足".into()
    } else if detail.contains("429")
        || detail.contains("too many requests")
        || detail.contains("rate limit")
    {
        "云端请求过于频繁".into()
    } else if detail.contains("timeout") || detail.contains("timed out") {
        "云端请求超时".into()
    } else if detail.contains("network")
        || detail.contains("connection")
        || detail.contains("dns")
        || detail.contains("broken pipe")
    {
        "网络连接失败".into()
    } else if detail.contains("409") || detail.contains("conflict") {
        "云端数据冲突".into()
    } else if detail.contains("500")
        || detail.contains("502")
        || detail.contains("503")
        || detail.contains("504")
        || detail.contains("service unavailable")
    {
        "云端服务暂时不可用".into()
    } else {
        "同步失败".into()
    }
}

pub fn append_history(p: &ps_db::Partition, entry: SyncHistoryEntry) -> Result<()> {
    let tx = p.db.unchecked_transaction()?;
    let existing = tx
        .query_row(
            "SELECT value FROM client_settings WHERE key=?",
            [HISTORY_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let mut entries: Vec<SyncHistoryEntry> = existing
        .map(|value| serde_json::from_str(&value))
        .transpose()?
        .unwrap_or_default();
    entries.insert(0, entry);
    entries.truncate(HISTORY_LIMIT);
    tx.execute(
        "INSERT OR REPLACE INTO client_settings VALUES(?,?)",
        params![HISTORY_KEY, serde_json::to_string(&entries)?],
    )?;
    tx.commit()?;
    Ok(())
}

pub fn list_history(p: &ps_db::Partition) -> Result<V> {
    let entries: Vec<SyncHistoryEntry> = serde_json::from_value(get(p, HISTORY_KEY, json!([]))?)?;
    let last_audit = get(p, AUDIT_KEY, V::Null)?;
    Ok(json!({ "entries": entries, "lastAudit": last_audit }))
}

pub struct LocalBookSummary {
    pub book_id: String,
    pub title: String,
    pub hash: String,
}

fn known_hashes(known_books: &[LocalBookSummary]) -> HashSet<String> {
    known_books.iter().map(|book| book.hash.clone()).collect()
}

fn hash_lookup(known_books: &[LocalBookSummary]) -> std::collections::HashMap<&str, (&str, &str)> {
    known_books
        .iter()
        .map(|book| {
            (
                book.hash.as_str(),
                (book.book_id.as_str(), book.title.as_str()),
            )
        })
        .collect()
}

pub fn audit_cloud(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    known_books: &[LocalBookSummary],
    control: &SyncControl,
) -> Result<V> {
    let known_hashes = known_hashes(known_books);
    let lookup = hash_lookup(known_books);
    let report = originals::audit_cloud_storage(remote, &known_hashes, control)?;
    let mut audit = serde_json::to_value(report)?;
    if let Some(books) = audit["books"].as_array_mut() {
        for book in books {
            let Some(hash) = book["hash"].as_str() else {
                continue;
            };
            if let Some((book_id, title)) = lookup.get(hash) {
                book["bookId"] = json!(book_id);
                book["title"] = json!(title);
            }
        }
    }
    audit["auditedAt"] = json!(now());
    set(p, AUDIT_KEY, &audit)?;
    Ok(audit)
}

pub fn prune_orphans(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    known_books: &[LocalBookSummary],
    control: &SyncControl,
) -> Result<V> {
    let started_at = now();
    let started = Instant::now();
    let known_hashes = known_hashes(known_books);
    let report = originals::prune_cloud_orphans(remote, &known_hashes, control)?;
    let bytes_transferred = report.freed_estimated_bytes;
    let audit = audit_cloud(p, remote, known_books, control)?;
    let finished_at = now();
    append_history(
        p,
        SyncHistoryEntry {
            id: id(),
            started_at,
            finished_at,
            duration_ms: u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
            trigger: "prune".into(),
            outcome: "success".into(),
            uploaded_books: 0,
            downloaded_books: 0,
            bytes_transferred,
            conflicts_count: 0,
            omitted_count: 0,
            error_summary: None,
        },
    )?;
    Ok(json!({ "report": report, "audit": audit }))
}

pub struct BookTransferInfo<'a> {
    pub book_id: &'a str,
    pub title: &'a str,
    pub hash: &'a str,
    pub size: usize,
    pub concurrency: usize,
}

pub fn upload_original_resumable(
    remote: &(impl Cloud + Sync),
    source: &Path,
    info: &BookTransferInfo<'_>,
    control: &SyncControl,
) -> Result<()> {
    let prefix = format!("vault/books/{}/", info.hash);
    let existing_keys: HashSet<String> = remote.list(&prefix)?.into_iter().collect();
    let params = ChunkTransferParams {
        hash: info.hash,
        size: info.size,
        concurrency: info.concurrency,
        control,
        book_id: info.book_id,
        book_title: info.title,
    };
    originals::upload_chunks_resumable(remote, source, &existing_keys, &params)
}

pub fn download_original_resumable(
    remote: &(impl Cloud + Sync),
    dest: &Path,
    info: &BookTransferInfo<'_>,
    control: &SyncControl,
) -> Result<()> {
    let params = ChunkTransferParams {
        hash: info.hash,
        size: info.size,
        concurrency: info.concurrency,
        control,
        book_id: info.book_id,
        book_title: info.title,
    };
    originals::download_chunks_resumable(remote, dest, &params)
}

pub fn resolve_all_conflicts(p: &ps_db::Partition, resolution: &str) -> Result<usize> {
    ensure!(
        matches!(resolution, "keep_both" | "keep_local" | "keep_remote"),
        "invalid conflict resolution"
    );
    let journal = Journal::open(&p.db)?;
    let conflicts = journal.pending_conflicts()?;
    let mut resolved = 0;
    for item in conflicts {
        match resolution {
            "keep_both" => journal.keep_both(&item.id)?,
            "keep_local" | "keep_remote" => {
                if journal
                    .resolve_mark(&item.id, resolution == "keep_remote")
                    .is_err()
                {
                    journal.keep_both(&item.id)?;
                }
            }
            _ => unreachable!(),
        }
        resolved += 1;
    }
    Ok(resolved)
}

pub fn parse_batch_book_ids(args: &V) -> Result<(Vec<String>, &'static str)> {
    let values = args
        .get("bookIds")
        .and_then(V::as_array)
        .context("bookIds must be an array")?;
    ensure!(
        (1..=500).contains(&values.len()),
        "bookIds count out of range"
    );
    let mut seen = HashSet::with_capacity(values.len());
    let mut book_ids = Vec::with_capacity(values.len());
    for value in values {
        let book_id = value.as_str().context("bookIds must contain strings")?;
        ensure!(!book_id.trim().is_empty(), "bookId must not be empty");
        ensure!(seen.insert(book_id), "bookIds must be unique");
        book_ids.push(book_id.to_owned());
    }
    let action = match args.get("action").and_then(V::as_str) {
        Some("include") => "include",
        Some("exclude") => "exclude",
        Some("delete_cloud") => "delete_cloud",
        _ => anyhow::bail!("invalid batch action"),
    };
    Ok((book_ids, action))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn test_partition() -> Result<(tempfile::TempDir, ps_db::Partition)> {
        let root = tempfile::tempdir()?;
        let partition = ps_db::Partition::open(&root.path().join("partition"), "device")?;
        partition.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT",
        )?;
        Ok((root, partition))
    }

    fn install_guard(flag: Arc<AtomicBool>) -> ActiveSyncGuard {
        *recover_lock(active_cancel()) = Some(Arc::clone(&flag));
        ActiveSyncGuard { flag }
    }

    #[test]
    fn cancel_guard_does_not_clear_a_newer_sync() -> Result<()> {
        let old_flag = Arc::new(AtomicBool::new(false));
        let old_guard = install_guard(old_flag.clone());
        let new_flag = Arc::new(AtomicBool::new(false));
        let new_guard = install_guard(new_flag.clone());

        drop(old_guard);
        assert!(
            recover_lock(active_cancel())
                .as_ref()
                .is_some_and(|flag| Arc::ptr_eq(flag, &new_flag))
        );
        assert_eq!(cancel_active()?, json!({ "cancelled": true }));
        assert!(new_flag.load(Ordering::Acquire));

        drop(new_guard);
        assert!(recover_lock(active_cancel()).is_none());
        assert_eq!(cancel_active()?, json!({ "cancelled": false }));
        Ok(())
    }

    #[test]
    fn policy_helpers_accept_known_modes_and_bound_concurrency() -> Result<()> {
        assert_eq!(DEFAULT_AUTO_SYNC_MODE, "smart");
        assert_eq!(DEFAULT_SYNC_CONCURRENCY, 3);
        assert_eq!(validate_auto_sync_mode("off")?, "off");
        assert_eq!(validate_auto_sync_mode("launch")?, "launch");
        assert_eq!(validate_auto_sync_mode("smart")?, "smart");
        assert!(validate_auto_sync_mode("manual").is_err());
        assert_eq!(clamp_concurrency(0), 1);
        assert_eq!(clamp_concurrency(4), 4);
        assert_eq!(clamp_concurrency(99), 4);
        Ok(())
    }

    #[test]
    fn history_is_newest_first_and_capped() -> Result<()> {
        let (_root, partition) = test_partition()?;
        for index in 0..31 {
            append_history(
                &partition,
                SyncHistoryEntry {
                    id: format!("entry-{index}"),
                    started_at: "2026-01-01T00:00:00Z".into(),
                    finished_at: "2026-01-01T00:00:01Z".into(),
                    duration_ms: 1,
                    trigger: "manual".into(),
                    outcome: "success".into(),
                    uploaded_books: 0,
                    downloaded_books: 0,
                    bytes_transferred: 0,
                    conflicts_count: 0,
                    omitted_count: 0,
                    error_summary: None,
                },
            )?;
        }
        let history = list_history(&partition)?;
        let entries = history["entries"].as_array().context("entries")?;
        assert_eq!(entries.len(), HISTORY_LIMIT);
        assert_eq!(entries[0]["id"], "entry-30");
        assert_eq!(entries[29]["id"], "entry-1");
        Ok(())
    }

    #[test]
    fn error_summaries_are_safe_and_classified() {
        let error = anyhow::anyhow!("request failed at <URL> token=<REDACTED> status 401");
        let summary = sanitize_error_summary(&error);
        assert_eq!(summary, "云端认证失败");
        assert!(!summary.contains("<URL>"));
        assert!(!summary.contains("<REDACTED>"));
        assert_eq!(sanitize_error_summary(&SyncCancelled.into()), "已取消同步");
    }

    struct MemoryCloud {
        objects: Mutex<BTreeMap<String, Vec<u8>>>,
    }

    impl MemoryCloud {
        fn new(objects: impl IntoIterator<Item = (String, Vec<u8>)>) -> Self {
            Self {
                objects: Mutex::new(objects.into_iter().collect()),
            }
        }
    }

    impl Cloud for MemoryCloud {
        fn list(&self, prefix: &str) -> Result<Vec<String>> {
            Ok(recover_lock(&self.objects)
                .keys()
                .filter(|key| key.starts_with(prefix))
                .cloned()
                .collect())
        }

        fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
            recover_lock(&self.objects).insert(key.into(), body.into());
            Ok(())
        }

        fn get(&self, key: &str) -> Result<Vec<u8>> {
            recover_lock(&self.objects)
                .get(key)
                .cloned()
                .ok_or(CloudObjectMissing.into())
        }

        fn delete(&self, key: &str) -> Result<()> {
            recover_lock(&self.objects).remove(key);
            Ok(())
        }
    }

    #[test]
    fn audit_enriches_books_and_prune_refreshes_snapshot() -> Result<()> {
        let (_root, partition) = test_partition()?;
        let known_hash = "a".repeat(64);
        let orphan_hash = "b".repeat(64);
        let cloud = MemoryCloud::new([
            (format!("vault/books/{known_hash}/0"), vec![1]),
            (format!("vault/books/{known_hash}/complete"), vec![]),
            (format!("vault/books/{orphan_hash}/0"), vec![2]),
        ]);
        let books = [LocalBookSummary {
            book_id: "book-a".into(),
            title: "Example".into(),
            hash: known_hash,
        }];
        let control = SyncControl::default();

        let audit = audit_cloud(&partition, &cloud, &books, &control)?;
        assert_eq!(audit["bookCount"], 2);
        assert_eq!(audit["books"][0]["bookId"], "book-a");
        assert_eq!(audit["books"][0]["title"], "Example");
        assert_eq!(audit["books"][1]["isOrphan"], true);

        let result = prune_orphans(&partition, &cloud, &books, &control)?;
        assert_eq!(result["report"]["removedChunks"], 1);
        assert_eq!(result["audit"]["bookCount"], 1);
        assert!(
            cloud
                .list(&format!("vault/books/{orphan_hash}/"))?
                .is_empty()
        );
        Ok(())
    }

    #[test]
    fn batch_book_ids_validate_shape_uniqueness_and_action() -> Result<()> {
        let args = json!({"bookIds": ["book-a", "book-b"], "action": "exclude"});
        let (ids, action) = parse_batch_book_ids(&args)?;
        assert_eq!(ids, vec!["book-a".to_owned(), "book-b".to_owned()]);
        assert_eq!(action, "exclude");
        assert!(parse_batch_book_ids(&json!({"bookIds": [], "action": "include"})).is_err());
        assert!(
            parse_batch_book_ids(&json!({"bookIds": ["book-a", "book-a"], "action": "include"}))
                .is_err()
        );
        assert!(
            parse_batch_book_ids(&json!({"bookIds": ["book-a"], "action": "unknown"})).is_err()
        );
        Ok(())
    }
}
