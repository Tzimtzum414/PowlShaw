use anyhow::{Result, ensure};
use ps_sync_byos::{
    Cloud, CloudBackend, CloudObjectMissing, GoogleDriveRemote, MAX_SEGMENT, Remote, SyncCancelled,
    SyncControl, SyncPhase, SyncProgressUpdate,
    originals::{
        ChunkTransferParams, DEFAULT_CHUNK_CONCURRENCY, PruneOptions, ReservedDelete,
        audit_cloud_storage, begin_restore, book_deletions, cloud_original_bytes,
        download_chunks_resumable, download_versioned, finish_delete, finish_delete_controlled,
        finish_deletes_controlled, prune_cloud_orphans, reserve_delete, restore_original,
        upload_allowed, upload_chunks_resumable, upload_versioned, verify_cloud_original,
    },
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs, io,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};

#[derive(Default)]
struct Memory {
    objects: Mutex<BTreeMap<String, Vec<u8>>>,
    puts: AtomicUsize,
    gets: AtomicUsize,
    depth_one: bool,
    fail_first: Option<io::ErrorKind>,
    throttle_on: Option<&'static str>,
    lost_ack: Option<String>,
    cancel_put: bool,
    protect_after_listing: Option<String>,
    protect_after_delete: Option<String>,
    fail_lookup: bool,
    replace_chunk: Option<String>,
    lists: Mutex<BTreeMap<String, usize>>,
    deletes: Mutex<Vec<String>>,
    fail_delete: Option<String>,
    wait_for_chunks: usize,
    workers: Mutex<HashSet<std::thread::ThreadId>>,
    ready: Condvar,
}

impl Memory {
    fn check_throttle(&self, method: &str) -> Result<()> {
        if self.throttle_on == Some(method) {
            return Err(ps_sync_byos::drive::DriveHttpError {
                code: "rate_limited",
                status: 429,
                retry_after: Some(30),
            }
            .into());
        }
        Ok(())
    }

    fn list_count(&self, prefix: &str) -> usize {
        self.lists
            .lock()
            .expect("lists")
            .get(prefix)
            .copied()
            .unwrap_or(0)
    }

    // Hold the first calls until all expected workers have entered the mock.
    // A bounded wait makes accidental serialization a failure, not a hang.
    fn meet_workers(&self, key: &str) -> Result<()> {
        if self.wait_for_chunks == 0
            || !key.starts_with("vault/books/")
            || key.ends_with("/complete")
        {
            return Ok(());
        }
        let mut workers = self.workers.lock().expect("workers");
        workers.insert(std::thread::current().id());
        self.ready.notify_all();
        let (workers, _) = self
            .ready
            .wait_timeout_while(workers, std::time::Duration::from_secs(5), |ids| {
                ids.len() < self.wait_for_chunks
            })
            .expect("worker wait");
        ensure!(
            workers.len() >= self.wait_for_chunks,
            "workers did not overlap"
        );
        Ok(())
    }

    fn seed(&self, key: &str, bytes: &[u8]) {
        self.objects
            .lock()
            .expect("objects")
            .insert(key.into(), bytes.into());
    }

    fn has(&self, key: &str) -> bool {
        self.objects.lock().expect("objects").contains_key(key)
    }
}

impl Cloud for Memory {
    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        *self
            .lists
            .lock()
            .expect("lists")
            .entry(prefix.into())
            .or_default() += 1;
        if self.replace_chunk.as_deref() == Some(prefix) {
            let mut objects = self.objects.lock().expect("objects");
            objects.remove(&format!("{prefix}0"));
            objects.insert(format!("{prefix}1"), vec![1]);
        }
        let mut keys = BTreeSet::new();
        for key in self.objects.lock().expect("objects").keys() {
            if let Some(rest) = key.strip_prefix(prefix) {
                if self.depth_one
                    && let Some((dir, _)) = rest.split_once('/')
                {
                    keys.insert(format!("{prefix}{dir}/"));
                } else {
                    keys.insert(key.clone());
                }
            }
        }
        if prefix.starts_with("vault/books/")
            && prefix != "vault/books/"
            && let Some(protected) = &self.protect_after_listing
        {
            self.seed(protected, b"");
        }
        Ok(keys.into_iter().collect())
    }

    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        let attempt = self.puts.fetch_add(1, Ordering::Relaxed);
        self.check_throttle("PUT")?;
        if self.cancel_put {
            return Err(SyncCancelled.into());
        }
        if attempt == 0
            && let Some(kind) = self.fail_first
        {
            return Err(io::Error::from(kind).into());
        }
        let mut objects = self.objects.lock().expect("objects");
        let prior = objects
            .entry(key.to_owned())
            .or_insert_with(|| body.to_vec());
        ensure!(prior == body, "immutable conflict");
        if self.lost_ack.as_deref() == Some(key) {
            return Err(io::Error::from(io::ErrorKind::TimedOut).into());
        }
        Ok(())
    }

    fn get(&self, key: &str) -> Result<Vec<u8>> {
        self.gets.fetch_add(1, Ordering::Relaxed);
        self.check_throttle("GET")?;
        ensure!(!self.fail_lookup, "lookup unavailable");
        let bytes = self.objects.lock().expect("objects").get(key).cloned();
        // Resolve all reads in the batch before a missing key can cancel peers.
        self.meet_workers(key)?;
        bytes.ok_or_else(|| CloudObjectMissing.into())
    }

    fn delete(&self, key: &str) -> Result<()> {
        self.deletes.lock().expect("deletes").push(key.into());
        self.meet_workers(key)?;
        if self.fail_delete.as_deref() == Some(key) {
            return Err(io::Error::other("chunk delete failed").into());
        }
        self.objects.lock().expect("objects").remove(key);
        if let Some(protected) = &self.protect_after_delete {
            self.seed(protected, b"");
        }
        Ok(())
    }
}

fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn data() -> Vec<u8> {
    let mut data = vec![0; MAX_SEGMENT * 5 + 17];
    for (i, chunk) in data.chunks_mut(MAX_SEGMENT).enumerate() {
        chunk.fill(i as u8);
    }
    data
}

fn monitor(cancel_after_first: bool) -> (SyncControl, Arc<Mutex<Vec<SyncProgressUpdate>>>) {
    let events = Arc::new(Mutex::new(vec![]));
    let log = Arc::clone(&events);
    let cancel = Arc::new(AtomicBool::new(false));
    let signal = Arc::clone(&cancel);
    let control = SyncControl {
        cancel,
        progress: Some(Arc::new(move |update| {
            if cancel_after_first && update.completed_bytes > 0 {
                signal.store(true, Ordering::Release);
            }
            log.lock().expect("events").push(update);
        })),
    };
    (control, events)
}

fn assert_progress(events: &[SyncProgressUpdate], phase: SyncPhase, size: usize) {
    let mut previous = 0;
    for update in events {
        assert_eq!(update.phase, phase);
        assert_eq!(update.book_id.as_deref(), Some("b"));
        assert_eq!(update.book_title.as_deref(), Some("Book"));
        assert_eq!(update.total_bytes, size as u64);
        assert!((previous..=update.total_bytes).contains(&update.completed_bytes));
        assert!(update.completed_items <= update.total_items);
        previous = update.completed_bytes;
    }
    assert_eq!(previous, size as u64);
    let last = events.last().expect("final update");
    assert_eq!(last.completed_items, last.total_items);
}

#[test]
fn backends_are_thread_safe() {
    fn assert_sync<T: Send + Sync>() {}
    assert_sync::<Remote>();
    assert_sync::<GoogleDriveRemote>();
    assert_sync::<CloudBackend>();
    assert_sync::<SyncControl>();
    assert_sync::<Memory>();
}

#[test]
fn parallel_resume_skips_sparse_chunks_including_the_short_tail() -> Result<()> {
    let remote = Memory::default();
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("source");
    let dest = dir.path().join("dest");
    let data = data();
    fs::write(&source, &data)?;
    let digest = hash(&data);
    let prefix = format!("vault/books/{digest}/");
    remote.seed(&format!("{prefix}1"), &data[MAX_SEGMENT..2 * MAX_SEGMENT]);
    remote.seed(&format!("{prefix}5"), &data[MAX_SEGMENT * 5..]);
    let mut existing: HashSet<_> = remote.list(&prefix)?.into_iter().collect();
    existing.extend(["01", "+1", "99", "complete"].map(|s| format!("{prefix}{s}")));
    let (upload, events) = monitor(false);
    upload_chunks_resumable(
        &remote,
        &source,
        &existing,
        &ChunkTransferParams {
            concurrency: usize::MAX,
            ..ChunkTransferParams::new(&digest, data.len(), &upload, "b", "Book")
        },
    )?;
    assert_eq!(remote.puts.load(Ordering::Relaxed), 4);
    let events = events.lock().expect("events");
    assert_eq!(events[0].completed_bytes, (MAX_SEGMENT + 17) as u64);
    assert_progress(&events, SyncPhase::OriginalsUpload, data.len());
    let json = serde_json::to_value(&events[0])?;
    assert_eq!(json["phase"], "originalsUpload");
    assert_eq!(json["bookId"], "b");
    assert_eq!(json["totalItems"], 6);
    assert!(json["bytesPerSec"].is_u64());
    let (download, log) = monitor(false);
    download_chunks_resumable(
        &remote,
        &dest,
        &ChunkTransferParams {
            concurrency: DEFAULT_CHUNK_CONCURRENCY,
            ..ChunkTransferParams::new(&digest, data.len(), &download, "b", "Book")
        },
    )?;
    assert!(fs::read(dest)? == data);
    assert_progress(
        &log.lock().expect("events"),
        SyncPhase::OriginalsDownload,
        data.len(),
    );
    let all = remote.list(&prefix)?.into_iter().collect();
    let (resume, log) = monitor(false);
    upload_chunks_resumable(
        &remote,
        &source,
        &all,
        &ChunkTransferParams {
            concurrency: 0,
            ..ChunkTransferParams::new(&digest, data.len(), &resume, "b", "Book")
        },
    )?;
    assert_progress(
        &log.lock().expect("events"),
        SyncPhase::OriginalsUpload,
        data.len(),
    );
    assert_eq!(remote.puts.load(Ordering::Relaxed), 4);
    Ok(())
}

#[test]
fn callbacks_can_cancel_both_directions_between_chunks() -> Result<()> {
    let remote = Memory::default();
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("original");
    let data = data();
    let digest = hash(&data);
    fs::write(&path, &data)?;
    let (control, _) = monitor(true);
    let error = upload_chunks_resumable(
        &remote,
        &path,
        &HashSet::new(),
        &ChunkTransferParams {
            concurrency: 0,
            ..ChunkTransferParams::new(&digest, data.len(), &control, "b", "Book")
        },
    )
    .expect_err("cancel upload");
    assert!(error.is::<SyncCancelled>());
    assert_eq!(remote.puts.load(Ordering::Relaxed), 1);
    for (index, bytes) in data.chunks(MAX_SEGMENT).enumerate() {
        remote.seed(&format!("vault/books/{digest}/{index}"), bytes);
    }
    fs::write(&path, b"keep")?;
    let (control, _) = monitor(true);
    let error = download_chunks_resumable(
        &remote,
        &path,
        &ChunkTransferParams {
            concurrency: 1,
            ..ChunkTransferParams::new(&digest, data.len(), &control, "b", "Book")
        },
    )
    .expect_err("cancel download");
    assert!(error.is::<SyncCancelled>());
    assert_eq!(remote.gets.load(Ordering::Relaxed), 1);
    assert_eq!(fs::read(&path)?, b"keep");
    let (resume, log) = monitor(false);
    download_chunks_resumable(
        &remote,
        &path,
        &ChunkTransferParams {
            concurrency: 3,
            ..ChunkTransferParams::new(&digest, data.len(), &resume, "b", "Book")
        },
    )?;
    assert_eq!(
        remote.gets.load(Ordering::Relaxed),
        data.len().div_ceil(MAX_SEGMENT)
    );
    let log = log.lock().expect("events");
    assert_eq!(log[0].completed_bytes, MAX_SEGMENT as u64);
    assert_progress(&log, SyncPhase::OriginalsDownload, data.len());
    assert!(fs::read(&path)? == data);
    assert_eq!(fs::read_dir(dir.path())?.count(), 1);
    Ok(())
}

#[test]
fn chunk_upload_preserves_cooldowns_from_writes_and_confirmation_reads() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("original");
    fs::write(&path, b"x")?;
    let digest = hash(b"x");
    let control = SyncControl::default();
    let params = ChunkTransferParams::new(&digest, 1, &control, "b", "Book");
    for (method, expected_reads) in [("PUT", 0), ("GET", 1)] {
        let remote = Memory {
            throttle_on: Some(method),
            fail_first: Some(io::ErrorKind::TimedOut),
            ..Memory::default()
        };
        let error = upload_chunks_resumable(&remote, &path, &HashSet::new(), &params)
            .expect_err("server cooldown");
        assert_eq!(remote.puts.load(Ordering::Relaxed), 1);
        assert_eq!(remote.gets.load(Ordering::Relaxed), expected_reads);
        assert_eq!(
            ps_sync_byos::ByosFailure::retry_after_seconds(&error),
            Some(30)
        );
    }
    Ok(())
}

#[test]
fn retries_only_unambiguous_transient_upload_failures() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("original");
    fs::write(&path, b"x")?;
    for (failure, cancel, attempts) in [
        (Some(io::ErrorKind::ConnectionRefused), false, 2),
        (Some(io::ErrorKind::NetworkUnreachable), false, 2),
        (Some(io::ErrorKind::Interrupted), false, 2),
        (Some(io::ErrorKind::TimedOut), false, 1),
        (Some(io::ErrorKind::PermissionDenied), false, 1),
        (None, true, 1),
    ] {
        let remote = Memory {
            fail_first: failure,
            cancel_put: cancel,
            ..Memory::default()
        };
        let control = SyncControl::default();
        let digest = hash(b"x");
        let result = upload_chunks_resumable(
            &remote,
            &path,
            &HashSet::new(),
            &ChunkTransferParams {
                concurrency: 2,
                ..ChunkTransferParams::new(&digest, 1, &control, "b", "Book")
            },
        );
        assert_eq!(remote.puts.load(Ordering::Relaxed), attempts);
        assert_eq!(result.is_ok(), attempts == 2);
        if cancel {
            assert!(result.expect_err("cancelled").is::<SyncCancelled>());
        }
    }
    Ok(())
}

#[test]
fn failed_parallel_batch_checkpoints_only_the_contiguous_prefix_and_resumes() -> Result<()> {
    check_download_gap(2, 2 * MAX_SEGMENT + 17)
}

#[test]
fn middle_gap_never_appends_the_later_full_chunk_to_the_checkpoint() -> Result<()> {
    check_download_gap(1, 3 * MAX_SEGMENT)
}

#[test]
fn first_chunk_gap_never_creates_a_checkpoint_from_later_successes() -> Result<()> {
    check_download_gap(0, 3 * MAX_SEGMENT)
}

fn check_download_gap(missing: usize, size: usize) -> Result<()> {
    let data = &data()[..size];
    let digest = hash(data);
    let prefix = format!("vault/books/{digest}/");
    let weak = ps_sync_byos::default_network_config().weak_network_mode;
    let remote = Memory {
        wait_for_chunks: if weak { 2 } else { 3 },
        ..Memory::default()
    };
    let dir = tempfile::tempdir()?;
    let dest = dir.path().join("original");
    let part = dir.path().join(format!("original.byos-{digest}.part"));
    fs::write(&dest, b"keep")?;
    for (index, bytes) in data.chunks(MAX_SEGMENT).enumerate() {
        if index != missing {
            remote.seed(&format!("{prefix}{index}"), bytes);
        }
    }
    let (control, log) = monitor(false);
    let error = download_chunks_resumable(
        &remote,
        &dest,
        &ChunkTransferParams {
            concurrency: 3,
            ..ChunkTransferParams::new(&digest, data.len(), &control, "b", "Book")
        },
    )
    .expect_err("missing chunk");
    assert!(error.is::<CloudObjectMissing>());
    assert_eq!(fs::read(&dest)?, b"keep");
    let saved = missing * MAX_SEGMENT;
    if saved == 0 {
        assert!(!part.exists());
    } else {
        let checkpoint = fs::read(&part)?;
        let tag = b"PS-BYOS-PARTIAL-1";
        assert_eq!(checkpoint.len(), saved + tag.len());
        assert!(checkpoint[..saved] == data[..saved]);
        assert_eq!(&checkpoint[saved..], tag);
    }
    assert_eq!(
        log.lock()
            .expect("events")
            .last()
            .expect("progress")
            .completed_bytes,
        saved as u64
    );
    let before = remote.gets.load(Ordering::Relaxed);
    assert_eq!(before, if weak && missing < 2 { 2 } else { 3 });
    remote.seed(
        &format!("{prefix}{missing}"),
        &data[saved..(saved + MAX_SEGMENT).min(data.len())],
    );
    // Retrying a checkpointed GET would now fail, even if the request count matched.
    for index in 0..missing {
        remote
            .objects
            .lock()
            .expect("objects")
            .remove(&format!("{prefix}{index}"));
    }
    let (resume, log) = monitor(false);
    download_chunks_resumable(
        &remote,
        &dest,
        &ChunkTransferParams::new(&digest, data.len(), &resume, "b", "Book"),
    )?;
    assert_eq!(remote.gets.load(Ordering::Relaxed) - before, 3 - missing);
    let events = log.lock().expect("events");
    assert_eq!(events[0].completed_items, missing);
    assert_progress(&events, SyncPhase::OriginalsDownload, data.len());
    assert!(fs::read(&dest)? == data);
    assert!(!part.exists());
    Ok(())
}

#[test]
fn transfer_width_caps_the_first_batch_for_the_active_network() -> Result<()> {
    let data = data();
    let digest = hash(&data);
    let cap = if ps_sync_byos::default_network_config().weak_network_mode {
        2
    } else {
        4
    };
    for (concurrency, expected) in [(0, 1), (1, 1), (3, cap.min(3)), (usize::MAX, cap)] {
        let dir = tempfile::tempdir()?;
        let remote = Memory::default();
        for (index, bytes) in data.chunks(MAX_SEGMENT).enumerate() {
            remote.seed(&format!("vault/books/{digest}/{index}"), bytes);
        }
        // The first callback with bytes runs after the entire first batch joins.
        let (control, _) = monitor(true);
        let error = download_chunks_resumable(
            &remote,
            &dir.path().join("dest"),
            &ChunkTransferParams {
                concurrency,
                ..ChunkTransferParams::new(&digest, data.len(), &control, "b", "Book")
            },
        )
        .expect_err("cancel after first batch");
        assert!(error.is::<SyncCancelled>());
        assert_eq!(remote.gets.load(Ordering::Relaxed), expected);
    }
    Ok(())
}

#[test]
fn missing_wrong_length_and_wrong_digest_never_replace_an_original() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let dest = dir.path().join("dest");
    fs::write(&dest, b"keep")?;
    let remote = Memory::default();
    let digest = hash(b"x");
    let key = format!("vault/books/{digest}/0");
    let download = || {
        let control = SyncControl::default();
        download_chunks_resumable(
            &remote,
            &dest,
            &ChunkTransferParams {
                concurrency: 0,
                ..ChunkTransferParams::new(&digest, 1, &control, "b", "Book")
            },
        )
    };
    assert!(download().expect_err("missing").is::<CloudObjectMissing>());
    for bytes in [b"".as_slice(), b"xx", b"y"] {
        remote.seed(&key, bytes);
        assert!(download().is_err());
        assert_eq!(fs::read(&dest)?, b"keep");
    }
    let empty_digest = hash(b"");
    let control = SyncControl::default();
    download_chunks_resumable(
        &remote,
        &dest,
        &ChunkTransferParams {
            concurrency: 4,
            ..ChunkTransferParams::new(&empty_digest, 0, &control, "b", "Book")
        },
    )?;
    assert!(fs::read(&dest)?.is_empty());
    assert_eq!(fs::read_dir(dir.path())?.count(), 1);
    Ok(())
}

#[test]
fn flat_audits_use_one_listing_and_depth_one_descends_once_per_book() -> Result<()> {
    for depth_one in [false, true] {
        let remote = Memory {
            depth_one,
            ..Memory::default()
        };
        let prefixes = [0, 1, 2].map(|n| format!("vault/books/{}/", hash(&[n])));
        // A complete-only entry and a chunk-only entry both prove a flat listing.
        for (prefix, names) in
            prefixes
                .iter()
                .zip([&["complete"][..], &["0"], &["0", "1", "complete"]])
        {
            for name in names {
                remote.seed(&format!("{prefix}{name}"), b"x");
            }
        }
        let (control, log) = monitor(false);
        let audit = audit_cloud_storage(&remote, &HashSet::new(), &control)?;
        assert_eq!(
            (
                audit.book_count,
                audit.complete_book_count,
                audit.total_book_chunks
            ),
            (3, 2, 3)
        );
        assert_eq!(remote.list_count("vault/books/"), 1);
        for prefix in prefixes {
            assert_eq!(remote.list_count(&prefix), usize::from(depth_one));
        }
        let events = log.lock().expect("events");
        assert_eq!(events.len(), 4);
        for (index, event) in events.iter().enumerate() {
            assert_eq!(event.phase, SyncPhase::Auditing);
            assert_eq!((event.completed_items, event.total_items), (index, 3));
        }
    }
    Ok(())
}

#[test]
fn mixed_listing_descends_only_into_the_empty_directory_and_prunes_only_chunks() -> Result<()> {
    let remote = Memory::default();
    let [empty, partial, complete] = [0, 1, 2].map(|n| format!("vault/books/{}/", hash(&[n])));
    remote.seed(&empty, b"");
    remote.seed(&partial, b"");
    remote.seed(&format!("{partial}0"), b"x");
    remote.seed(&format!("{complete}complete"), b"");
    let control = SyncControl::default();
    let audit = audit_cloud_storage(&remote, &HashSet::new(), &control)?;
    assert_eq!(remote.list_count("vault/books/"), 1);
    assert_eq!(remote.list_count(&empty), 1);
    assert_eq!(remote.list_count(&partial), 0);
    assert_eq!(remote.list_count(&complete), 0);
    assert_eq!((audit.book_count, audit.complete_book_count), (2, 1));
    assert_eq!((audit.total_book_chunks, audit.orphan_chunk_count), (1, 1));

    let report = prune_cloud_orphans(&remote, &HashSet::new(), &control)?;
    assert_eq!(report.removed_chunks, 1);
    assert!(!remote.has(&format!("{partial}0")));
    assert!(remote.has(&empty) && remote.has(&partial));
    assert!(remote.has(&format!("{complete}complete")));
    Ok(())
}

#[test]
fn prune_rechecks_barriers_before_each_chunk_and_reports_progress() -> Result<()> {
    let remote = Memory::default();
    let [first, second, complete, restoring, local, pending] =
        [1, 2, 3, 4, 5, 6].map(|n| hash(&[n]));
    let key = |h: &str, n: usize| format!("vault/books/{h}/{n}");
    for h in [&first, &second, &complete, &restoring, &local, &pending] {
        for index in 0..4 {
            remote.seed(&key(h, index), b"x");
        }
    }
    remote.seed(&format!("vault/books/{complete}/complete"), b"");
    begin_restore(&remote, &restoring, &["a".repeat(32)])?;
    reserve_delete(&remote, &pending, &"b".repeat(32))?;
    let (control, log) = monitor(false);
    let report = prune_cloud_orphans(&remote, &HashSet::from([local.clone()]), &control)?;
    assert_eq!(report.removed_chunks, 8);
    // One global audit, then one full barrier listing per book and a complete probe per chunk.
    assert_eq!(remote.list_count("vault/book-deletions/"), 1 + 2);
    assert_eq!(remote.gets.load(Ordering::Relaxed), 8);
    for h in [&first, &second] {
        assert_eq!(remote.list_count(&format!("vault/books/{h}/")), 1);
        assert!((0..4).all(|i| !remote.has(&key(h, i))));
    }
    for h in [&complete, &restoring, &local, &pending] {
        assert!((0..4).all(|i| remote.has(&key(h, i))));
    }
    let events = log.lock().expect("events");
    let progress: Vec<_> = events
        .iter()
        .filter(|e| e.phase == SyncPhase::Pruning)
        .map(|e| (e.completed_items, e.total_items))
        .collect();
    assert_eq!(progress, (0..=8).map(|n| (n, 8)).collect::<Vec<_>>());
    Ok(())
}

fn cancel_on_first_delete() -> SyncControl {
    let cancel = Arc::new(AtomicBool::new(false));
    let signal = Arc::clone(&cancel);
    SyncControl {
        cancel,
        progress: Some(Arc::new(move |update| {
            if update.phase == SyncPhase::Pruning && update.completed_items == 1 {
                signal.store(true, Ordering::Release);
            }
        })),
    }
}

#[test]
fn pruning_checks_cancellation_between_chunks() {
    let remote = Memory::default();
    let prefix = format!("vault/books/{}/", hash(b"orphan"));
    for index in 0..3 {
        remote.seed(&format!("{prefix}{index}"), b"x");
    }
    let error = prune_cloud_orphans(&remote, &HashSet::new(), &cancel_on_first_delete())
        .expect_err("cancelled");
    assert!(error.is::<SyncCancelled>());
    assert_eq!(remote.deletes.lock().expect("deletes").len(), 1);
    assert!(remote.has(&format!("{prefix}1")));
    assert!(remote.has(&format!("{prefix}2")));
}

#[test]
fn audit_and_prune_respect_journals_local_books_and_all_barriers() -> Result<()> {
    for depth_one in [true, false] {
        let remote = Memory {
            depth_one,
            ..Memory::default()
        };
        let [complete, orphan, pending, restoring, local, deleted] =
            [1, 2, 3, 4, 5, 6].map(|n| hash(&[n]));
        let key = |h: &str, name: &str| format!("vault/books/{h}/{name}");
        let marker = "a".repeat(32);
        let journal = "vault/journals/device/1-1-a.ndjson";
        remote.seed(journal, b"segment");
        remote.seed("vault/journals/other/1-2-b.ndjson", b"segment");
        remote.seed("vault/journals/other/extra", b"ignore");
        for h in [&complete, &orphan, &pending, &restoring, &local, &deleted] {
            remote.seed(&key(h, "0"), b"x");
        }
        remote.seed(&key(&complete, "complete"), b"");
        remote.seed(&key(&orphan, "3"), b"x");
        for name in ["00", "+1", "meta", "nested/1"] {
            remote.seed(&key(&orphan, name), b"ignore");
        }
        remote.seed("vault/books/invalid/0", b"ignore");
        reserve_delete(&remote, &pending, &marker)?;
        begin_restore(&remote, &restoring, std::slice::from_ref(&marker))?;
        let tombstone = format!("vault/book-deletions/{deleted}.{marker}");
        remote.seed(&tombstone, b"deleted");
        let known = HashSet::from([local.clone()]);
        let control = SyncControl::default();
        let audit = audit_cloud_storage(&remote, &known, &control)?;
        assert_eq!(audit.journal_segment_count, 2);
        assert_eq!(audit.book_count, 6);
        assert_eq!(audit.complete_book_count, 1);
        assert_eq!(audit.orphan_book_count, 2);
        assert_eq!(audit.orphan_chunk_count, 3);
        assert_eq!(audit.total_book_chunks, 7);
        assert_eq!(audit.stale_pending_deletions, 1);
        assert_eq!(audit.estimated_book_bytes, 7 * MAX_SEGMENT as u64);
        assert_eq!(audit.estimated_orphan_bytes, 3 * MAX_SEGMENT as u64);
        let book = |h: &str| {
            audit
                .books
                .iter()
                .find(|book| book.hash == h)
                .expect("book")
        };
        assert!(book(&complete).complete);
        assert!(book(&pending).has_pending_delete);
        assert!(book(&deleted).has_deletion_marker);
        assert!(book(&orphan).is_orphan && book(&deleted).is_orphan);
        assert!(!book(&restoring).is_orphan && !book(&local).is_orphan);
        let mut expected = remote.objects.lock().expect("objects").clone();
        for chunk in [key(&orphan, "0"), key(&orphan, "3"), key(&deleted, "0")] {
            expected.remove(&chunk);
        }
        let report = prune_cloud_orphans(&remote, &known, &control)?;
        assert_eq!(report.removed_chunks, 3);
        assert_eq!(report.removed_markers, 0);
        assert_eq!(report.freed_estimated_bytes, audit.estimated_orphan_bytes);
        assert!(*remote.objects.lock().expect("objects") == expected);
        assert_eq!(
            prune_cloud_orphans(&remote, &known, &control)?.removed_chunks,
            0
        );
    }
    Ok(())
}

#[test]
fn uploading_protects_first_and_resumed_chunks_until_complete() -> Result<()> {
    use ps_sync_byos::originals::with_upload_reservation;
    let remote = Memory::default();
    let control = SyncControl::default();
    let local = HashSet::new();
    let h = hash(b"book");
    let prefix = format!("vault/books/{h}/");
    let markers = format!("vault/book-deletions/{h}.");
    with_upload_reservation(&remote, &h, |_| {
        remote.seed(&format!("{prefix}0"), b"a");
        assert_eq!(
            audit_cloud_storage(&remote, &local, &control)?.orphan_book_count,
            0
        );
        assert_eq!(
            prune_cloud_orphans(&remote, &local, &control)?.removed_chunks,
            0
        );
        with_upload_reservation(&remote, &h, |_| {
            assert_eq!(remote.list(&markers)?.len(), 2);
            remote.seed(&format!("{prefix}1"), b"b");
            assert_eq!(
                prune_cloud_orphans(&remote, &local, &control)?.removed_chunks,
                0
            );
            Ok(())
        })?;
        assert_eq!(remote.list(&markers)?.len(), 1);
        assert!(remote.has(&format!("{prefix}0")) && remote.has(&format!("{prefix}1")));
        remote.seed(&format!("{prefix}complete"), b"book");
        Ok(())
    })?;
    assert!(remote.list(&markers)?.is_empty());
    assert_eq!(
        prune_cloud_orphans(&remote, &local, &control)?.removed_chunks,
        0
    );
    let old = hash(b"old");
    remote.seed(&format!("vault/books/{old}/0"), b"orphan");
    remote.seed(
        &format!("vault/book-deletions/{old}.{}.uploading", "0".repeat(32)),
        b"uploading",
    );
    assert_eq!(
        prune_cloud_orphans(&remote, &local, &control)?.removed_chunks,
        1
    );
    remote.seed(
        &format!("{markers}7fffffffffffffffffffffffffffffff.pruning"),
        b"prune",
    );
    assert!(with_upload_reservation::<()>(&remote, &h, |_| panic!("DELETE in flight")).is_err());
    Ok(())
}

#[test]
fn a_complete_pending_or_restore_after_the_live_listing_blocks_the_book() -> Result<()> {
    let h = hash(b"book");
    let marker = format!("vault/book-deletions/{h}.{}", "f".repeat(32));
    let prefix = format!("vault/books/{h}/");
    for barrier in [
        format!("{prefix}complete"),
        format!("{marker}.pending"),
        format!("{marker}.restoring"),
        format!("vault/book-deletions/{h}.7fffffffffffffffffffffffffffffff.uploading"),
    ] {
        let remote = Memory {
            protect_after_listing: Some(barrier.clone()),
            ..Memory::default()
        };
        remote.seed(&format!("{prefix}0"), b"a");
        remote.seed(&format!("{prefix}1"), b"b");
        let report = prune_cloud_orphans(&remote, &HashSet::new(), &SyncControl::default())?;
        assert_eq!(report.removed_chunks, 0);
        assert_eq!(report.skipped_active, 1);
        assert!(remote.has(&format!("{prefix}0")));
        assert!(remote.has(&format!("{prefix}1")));
        assert!(remote.has(&barrier));
    }
    Ok(())
}

#[test]
fn a_complete_pending_or_restore_between_deletes_protects_remaining_chunks() -> Result<()> {
    let h = hash(b"book");
    let marker = format!("vault/book-deletions/{h}.{}", "f".repeat(32));
    let prefix = format!("vault/books/{h}/");
    for barrier in [
        format!("{prefix}complete"),
        format!("{marker}.pending"),
        format!("{marker}.restoring"),
        format!("vault/book-deletions/{h}.7fffffffffffffffffffffffffffffff.uploading"),
    ] {
        let remote = Memory {
            protect_after_delete: Some(barrier.clone()),
            ..Memory::default()
        };
        remote.seed(&format!("{prefix}0"), b"a");
        remote.seed(&format!("{prefix}1"), b"b");
        let (control, log) = monitor(false);
        let report = prune_cloud_orphans(&remote, &HashSet::new(), &control)?;
        assert_eq!((report.removed_chunks, report.skipped_active), (1, 1));
        assert_eq!(report.freed_estimated_bytes, MAX_SEGMENT as u64);
        assert!(!remote.has(&format!("{prefix}0")));
        assert!(remote.has(&format!("{prefix}1")));
        assert!(remote.has(&barrier));
        let events = log.lock().expect("events");
        assert_eq!(events.last().expect("progress").completed_items, 2);
    }
    Ok(())
}

#[test]
fn changed_chunk_indices_with_the_same_count_stop_pruning() -> Result<()> {
    let prefix = format!("vault/books/{}/", hash(b"x"));
    let remote = Memory {
        replace_chunk: Some(prefix.clone()),
        ..Memory::default()
    };
    remote.seed(&format!("{prefix}0"), b"x");
    let report = prune_cloud_orphans(&remote, &HashSet::new(), &SyncControl::default())?;
    assert_eq!((report.removed_chunks, report.skipped_active), (0, 1));
    assert!(remote.has(&format!("{prefix}1")));
    Ok(())
}

#[test]
fn invalid_hash_and_changed_source_size_do_not_create_chunks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("source");
    fs::write(&path, b"x")?;
    let remote = Memory::default();
    for (digest, size) in [("../other".to_string(), 1), (hash(b"xy"), 2)] {
        let control = SyncControl::default();
        assert!(
            upload_chunks_resumable(
                &remote,
                &path,
                &HashSet::new(),
                &ChunkTransferParams {
                    concurrency: 1,
                    ..ChunkTransferParams::new(&digest, size, &control, "b", "Book")
                },
            )
            .is_err()
        );
    }
    assert_eq!(remote.puts.load(Ordering::Relaxed), 0);
    Ok(())
}

#[test]
fn pruning_honors_cancellation_after_audit_before_first_delete() {
    let remote = Memory::default();
    let key = format!("vault/books/{}/0", hash(b"x"));
    remote.seed(&key, b"x");
    let cancel = Arc::new(AtomicBool::new(false));
    let control = SyncControl {
        cancel: Arc::clone(&cancel),
        progress: Some(Arc::new(move |update| {
            if update.phase == SyncPhase::Pruning {
                cancel.store(true, Ordering::Release);
            }
        })),
    };
    let error = prune_cloud_orphans(&remote, &HashSet::new(), &control).expect_err("cancelled");
    assert!(error.is::<SyncCancelled>());
    assert!(remote.has(&key));
}

#[test]
fn ambiguous_absence_and_cancellation_fail_closed() {
    let remote = Memory {
        fail_lookup: true,
        ..Memory::default()
    };
    let key = format!("vault/books/{}/0", hash(b"book"));
    remote.seed(&key, b"x");
    let control = SyncControl::default();
    assert!(prune_cloud_orphans(&remote, &HashSet::new(), &control).is_err());
    control.cancel.store(true, Ordering::Release);
    assert!(
        audit_cloud_storage(&remote, &HashSet::new(), &control)
            .expect_err("cancel audit")
            .is::<SyncCancelled>()
    );
    assert!(
        prune_cloud_orphans(&remote, &HashSet::new(), &control)
            .expect_err("cancel prune")
            .is::<SyncCancelled>()
    );
    assert!(remote.has(&key));
}

#[test]
fn controlled_delete_overlaps_workers_deduplicates_keys_and_retires_intents() -> Result<()> {
    let width = if ps_sync_byos::default_network_config().weak_network_mode {
        2
    } else {
        3
    };
    let h = hash(b"delete");
    let late_peer = format!("vault/book-deletions/{h}.{}.pending", "c".repeat(32));
    let remote = Memory {
        wait_for_chunks: width,
        protect_after_listing: Some(late_peer.clone()),
        ..Memory::default()
    };
    let prefix = format!("vault/books/{h}/");
    let token = "a".repeat(32);
    let peer = "b".repeat(32);
    let marker = format!("vault/book-deletions/{h}.{token}");
    reserve_delete(&remote, &h, &token)?;
    reserve_delete(&remote, &h, &peer)?;
    begin_restore(&remote, &h, std::slice::from_ref(&peer))?;
    // 2 is expected but absent from the listing. 9 and extra are unanticipated.
    for name in ["complete", "0", "1", "9", "extra", "dir/"] {
        remote.seed(&format!("{prefix}{name}"), b"x");
    }
    let (control, log) = monitor(false);
    let markers = finish_delete_controlled(&remote, &h, MAX_SEGMENT * 2 + 1, &token, &control)?;
    assert_eq!(markers, [token]);
    assert_eq!(remote.list_count(&prefix), 1);
    assert!(remote.has(&late_peer));
    assert!(remote.has(&marker));
    assert!(remote.has(&format!("{prefix}dir/")));
    assert!(!remote.has(&format!("{marker}.pending")));
    for state in ["pending", "restoring"] {
        assert!(!remote.has(&format!("vault/book-deletions/{h}.{peer}.{state}")));
    }
    let deletes = remote.deletes.lock().expect("deletes");
    assert_eq!(deletes[0], format!("{prefix}complete"));
    assert_eq!(deletes.last(), Some(&format!("{marker}.pending")));
    let mut children = deletes[1..6].to_vec();
    children.sort();
    assert_eq!(
        children,
        ["0", "1", "2", "9", "extra"].map(|key| format!("{prefix}{key}"))
    );
    assert_eq!(deletes.len(), 9);
    drop(deletes);
    let events = log.lock().expect("events");
    assert!(
        events
            .iter()
            .all(|e| e.phase == SyncPhase::Pruning && e.total_items == 5)
    );
    assert_eq!(events[0].completed_items, 0);
    assert_eq!(events[1].completed_items, 1);
    assert!(
        events
            .windows(2)
            .all(|w| w[0].completed_items < w[1].completed_items)
    );
    assert_eq!(events.last().expect("final").completed_items, 5);
    Ok(())
}

#[test]
fn cancelled_controlled_delete_keeps_its_reservation_for_retry() -> Result<()> {
    let remote = Memory::default();
    let h = hash(b"cancel");
    let token = "c".repeat(32);
    let marker = format!("vault/book-deletions/{h}.{token}");
    let prefix = format!("vault/books/{h}/");
    let size = 8 * MAX_SEGMENT;
    reserve_delete(&remote, &h, &token)?;
    remote.seed(&format!("{prefix}complete"), b"");
    for index in 0..8 {
        remote.seed(&format!("{prefix}{index}"), b"x");
    }
    let cancelled = SyncControl::default();
    cancelled.cancel.store(true, Ordering::Release);
    let error = finish_delete_controlled(&remote, &h, size, &token, &cancelled)
        .expect_err("already cancelled");
    assert!(error.is::<SyncCancelled>());
    assert!(remote.deletes.lock().expect("deletes").is_empty());

    let error = finish_delete_controlled(&remote, &h, size, &token, &cancel_on_first_delete())
        .expect_err("cancel during sweep");
    assert!(error.is::<SyncCancelled>());
    assert!(!remote.has(&format!("{prefix}complete")));
    assert!(remote.has(&format!("{marker}.pending")));
    assert!(!remote.has(&marker));
    let deleted = remote.deletes.lock().expect("deletes").len() - 1;
    let limit = if ps_sync_byos::default_network_config().weak_network_mode {
        2
    } else {
        3
    };
    assert!((1..=limit).contains(&deleted));

    finish_delete_controlled(&remote, &h, size, &token, &SyncControl::default())?;
    assert!(remote.has(&marker));
    assert!(!remote.has(&format!("{marker}.pending")));
    assert!(remote.list(&prefix)?.is_empty());
    Ok(())
}

#[test]
fn cancellation_or_chunk_error_during_sweep_preserves_all_reservations() -> Result<()> {
    let h = hash(b"interrupted");
    let token = "a".repeat(32);
    let peer = "b".repeat(32);
    let marker = format!("vault/book-deletions/{h}.{token}");
    let prefix = format!("vault/books/{h}/");
    for cancel in [true, false] {
        let mut remote = Memory {
            fail_delete: (!cancel).then(|| format!("{prefix}3")),
            ..Memory::default()
        };
        reserve_delete(&remote, &h, &token)?;
        reserve_delete(&remote, &h, &peer)?;
        begin_restore(&remote, &h, std::slice::from_ref(&peer))?;
        remote.seed(&format!("{prefix}complete"), b"");
        for index in 0..8 {
            remote.seed(&format!("{prefix}{index}"), b"x");
        }
        let puts_before = remote.puts.load(Ordering::Relaxed);
        let control = if cancel {
            cancel_on_first_delete()
        } else {
            SyncControl::default()
        };
        let error = finish_delete_controlled(&remote, &h, 8 * MAX_SEGMENT, &token, &control)
            .expect_err("interrupted sweep");
        if cancel {
            assert!(error.is::<SyncCancelled>());
        } else {
            assert!(error.is::<io::Error>());
            assert!(remote.has(&format!("{prefix}3")));
        }
        assert!(!remote.has(&format!("{prefix}complete")));
        assert!((0..8).any(|index| !remote.has(&format!("{prefix}{index}"))));
        assert_eq!(remote.puts.load(Ordering::Relaxed), puts_before);
        assert!(!remote.has(&marker));
        assert!(remote.has(&format!("{marker}.pending")));
        for state in ["pending", "restoring"] {
            assert!(remote.has(&format!("vault/book-deletions/{h}.{peer}.{state}")));
        }

        remote.fail_delete = None;
        finish_delete_controlled(
            &remote,
            &h,
            8 * MAX_SEGMENT,
            &token,
            &SyncControl::default(),
        )?;
        assert!(remote.has(&marker));
        assert!(!remote.has(&format!("{marker}.pending")));
        assert!(remote.list(&prefix)?.is_empty());
    }
    Ok(())
}

#[test]
fn mixed_size_sweeps_bound_workers_to_two_on_weak_networks_and_three_otherwise() -> Result<()> {
    let width = if ps_sync_byos::default_network_config().weak_network_mode {
        2
    } else {
        3
    };
    let bytes = data();
    let token = "d".repeat(32);
    for size in [MAX_SEGMENT + 1, 3 * MAX_SEGMENT, bytes.len()] {
        let body = &bytes[..size];
        let h = hash(body);
        let prefix = format!("vault/books/{h}/");
        let expected = width.min(size.div_ceil(MAX_SEGMENT));
        let remote = Memory {
            wait_for_chunks: expected,
            ..Memory::default()
        };
        reserve_delete(&remote, &h, &token)?;
        remote.seed(&format!("{prefix}complete"), b"");
        for (index, chunk) in body.chunks(MAX_SEGMENT).enumerate() {
            remote.seed(&format!("{prefix}{index}"), chunk);
        }
        let markers = finish_delete_controlled(&remote, &h, size, &token, &SyncControl::default())?;
        // The rendezvous requires overlap. Distinct worker IDs also bound the whole sweep.
        assert_eq!(remote.workers.lock().expect("workers").len(), expected);
        assert!(remote.list(&prefix)?.is_empty());
        assert_eq!(markers, std::slice::from_ref(&token));
        let marker = format!("vault/book-deletions/{h}.{token}");
        assert!(remote.has(&marker));
        assert!(!remote.has(&format!("{marker}.pending")));
    }
    Ok(())
}

#[test]
fn original_deletion_and_restore_protocol_is_unchanged() -> Result<()> {
    let remote = Memory::default();
    let h = hash(b"book");
    let marker = "b".repeat(32);
    let tokens = std::slice::from_ref(&marker);
    begin_restore(&remote, &h, tokens)?;
    assert!(book_deletions(&remote)?.is_empty());
    reserve_delete(&remote, &h, &marker)?;
    assert!(!upload_allowed(&remote, &h, tokens)?);
    assert_eq!(finish_delete(&remote, &h, 0, &marker)?, tokens);
    assert!(!upload_allowed(&remote, &h, &[])?);
    assert!(upload_allowed(&remote, &h, tokens)?);
    begin_restore(&remote, &h, tokens)?;
    restore_original(&remote, &h, tokens)?;
    assert!(book_deletions(&remote)?.is_empty());
    Ok(())
}

#[test]
fn versioned_resume_reuses_previous_job_and_reads_legacy() -> Result<()> {
    let data = vec![37; (2 << 20) + 17];
    let digest = hash(&data);
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("book");
    let dest = dir.path().join("original.epub");
    fs::write(&source, &data)?;
    let remote = Memory::default();
    let clean = SyncControl::default();
    let params = ChunkTransferParams {
        concurrency: 1,
        ..ChunkTransferParams::new(&digest, data.len(), &clean, "b", "Book")
    };
    upload_versioned(&remote, &source, &HashSet::new(), &params)?;
    let prefix = format!("vault/books/{digest}/");
    let manifest: serde_json::Value =
        serde_json::from_slice(&remote.get(&format!("{prefix}manifest.json"))?)?;
    assert_eq!(manifest["version"], 2);
    assert!(matches!(
        manifest["chunkSize"].as_u64(),
        Some(2097152 | 524288)
    ));
    let (interrupt, _) = monitor(true);
    let interrupted = ChunkTransferParams {
        control: &interrupt,
        ..params
    };
    assert!(
        download_versioned(&remote, &dest, &interrupted)
            .unwrap_err()
            .is::<SyncCancelled>()
    );
    assert!(dir.path().join("original.part").exists() && !dest.exists());
    remote.delete(&format!("{prefix}0"))?;
    download_versioned(&remote, &dest, &params)?;
    assert_eq!(fs::read(&dest)?, data);
    let old = Memory::default();
    for (i, chunk) in data.chunks(MAX_SEGMENT).enumerate() {
        old.seed(&format!("{prefix}{i}"), chunk);
    }
    download_versioned(&old, &dest, &params)?;
    assert_eq!(fs::read(&dest)?, data);
    Ok(())
}

#[test]
fn corrupted_resume_repairs_only_bad_chunks_and_restores_on_a_fresh_device() -> Result<()> {
    let data = vec![23; (2 << 20) + 17];
    let h = hash(&data);
    let prefix = format!("vault/books/{h}/");
    let marker = format!("{prefix}complete");
    let identity = format!("sha256:{h}:{}", data.len());
    let remote = Memory::default();
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("source");
    fs::write(&source, &data)?;
    let control = SyncControl::default();
    let params = ChunkTransferParams::new(&h, data.len(), &control, "id", "Book");
    let upload = || {
        let keys = remote.list(&prefix)?.into_iter().collect();
        upload_versioned(&remote, &source, &keys, &params)
    };
    upload()?;
    // Successful fresh PUTs don't incur a second download.
    assert_eq!(remote.gets.load(Ordering::Relaxed), 0);
    let manifest: serde_json::Value =
        serde_json::from_slice(&remote.get(&format!("{prefix}manifest.json"))?)?;
    let chunk = manifest["chunkSize"].as_u64().unwrap() as usize;
    let hashes: Vec<_> = data.chunks(chunk).map(hash).collect();
    assert_eq!(manifest["chunkSha256"], serde_json::json!(hashes));
    remote.seed(&marker, identity.as_bytes());
    for damaged in [vec![24; chunk], vec![23; chunk - 1]] {
        remote.seed(&format!("{prefix}0"), &damaged);
        assert!(verify_cloud_original(&remote, &params).is_err());
        let fresh = tempfile::tempdir()?;
        let dest = fresh.path().join("new-device");
        assert!(download_versioned(&remote, &dest, &params).is_err());
        assert!(!dest.exists() && !fresh.path().join("original.part").exists());
        let before = remote.puts.load(Ordering::Relaxed);
        upload()?;
        assert_eq!(remote.puts.load(Ordering::Relaxed), before + 1);
        assert!(!remote.has(&marker));
        remote.put_new(&marker, identity.as_bytes())?;
        verify_cloud_original(&remote, &params)?;
        download_versioned(&remote, &dest, &params)?;
        assert!(fs::read(dest)? == data);
    }
    let (cancel, _) = monitor(true);
    assert!(
        verify_cloud_original(
            &remote,
            &ChunkTransferParams {
                control: &cancel,
                ..params
            }
        )
        .unwrap_err()
        .is::<SyncCancelled>()
    );
    Ok(())
}

#[test]
fn complete_alone_and_legacy_manifests_require_real_chunk_verification() -> Result<()> {
    let data = b"original";
    let h = hash(data);
    let prefix = format!("vault/books/{h}/");
    let marker = format!("{prefix}complete");
    let identity = format!("sha256:{h}:{}", data.len());
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("original");
    fs::write(&source, data)?;
    let control = SyncControl::default();
    let params = ChunkTransferParams::new(&h, data.len(), &control, "id", "Book");
    for versioned in [false, true] {
        let remote = Memory::default();
        remote.seed(&marker, identity.as_bytes());
        if versioned {
            let manifest =
                serde_json::json!({"version":2,"hash":h,"size":data.len(),"chunkSize":524288});
            remote.seed(
                &format!("{prefix}manifest.json"),
                &serde_json::to_vec(&manifest)?,
            );
            remote.seed(&format!("{prefix}0"), b"damaged!");
        }
        assert!(verify_cloud_original(&remote, &params).is_err());
        let keys = remote.list(&prefix)?.into_iter().collect();
        upload_versioned(&remote, &source, &keys, &params)?;
        assert!(!remote.has(&marker));
        remote.put_new(&marker, identity.as_bytes())?;
        verify_cloud_original(&remote, &params)?;
        let fresh = tempfile::tempdir()?;
        let dest = fresh.path().join("restored");
        download_versioned(&remote, &dest, &params)?;
        assert_eq!(fs::read(dest)?, data);
    }
    Ok(())
}

#[test]
fn malformed_manifests_and_changed_sources_fail_before_publication() -> Result<()> {
    let h = hash(b"x");
    let prefix = format!("vault/books/{h}/");
    let remote = Memory::default();
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("source");
    fs::write(&source, b"x")?;
    let control = SyncControl::default();
    let params = ChunkTransferParams::new(&h, 1, &control, "id", "Book");
    for bytes in [
        b"{".to_vec(),
        serde_json::to_vec(
            &serde_json::json!({"version":2,"hash":h,"size":1,"chunkSize":524288,"chunkSha256":[]}),
        )?,
        serde_json::to_vec(
            &serde_json::json!({"version":2,"hash":h,"size":1,"chunkSize":524288,"chunkSha256":[hash(b"y")]}),
        )?,
    ] {
        remote.seed(&format!("{prefix}manifest.json"), &bytes);
        remote.seed(&format!("{prefix}0"), b"x");
        let keys = remote.list(&prefix)?.into_iter().collect();
        assert!(upload_versioned(&remote, &source, &keys, &params).is_err());
        assert!(download_versioned(&remote, &dir.path().join("dest"), &params).is_err());
        assert!(!remote.has(&format!("{prefix}complete")));
    }
    fs::write(&source, b"y")?;
    assert!(upload_versioned(&remote, &source, &HashSet::new(), &params).is_err());
    assert_eq!(remote.puts.load(Ordering::Relaxed), 0);
    assert!(remote.deletes.lock().unwrap().is_empty());
    // A user can still explicitly remove the damaged copy and re-upload.
    remote.seed(&format!("{prefix}manifest.json"), b"{");
    let token = "c".repeat(32);
    reserve_delete(&remote, &h, &token)?;
    let markers = finish_delete_controlled(&remote, &h, 1, &token, &control)?;
    assert!(remote.list(&prefix)?.is_empty());
    begin_restore(&remote, &h, &markers)?;
    fs::write(&source, b"x")?;
    upload_versioned(&remote, &source, &HashSet::new(), &params)?;
    remote.put_new(
        &format!("{prefix}complete"),
        format!("sha256:{h}:1").as_bytes(),
    )?;
    restore_original(&remote, &h, &markers)?;
    verify_cloud_original(&remote, &params)?;
    Ok(())
}

#[test]
fn lost_ack_is_resolved_by_readback_without_repeating_put() -> Result<()> {
    let h = hash(b"x");
    let prefix = format!("vault/books/{h}/");
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("source");
    fs::write(&source, b"x")?;
    let control = SyncControl::default();
    let params = ChunkTransferParams::new(&h, 1, &control, "id", "Book");
    for name in ["manifest.json", "0"] {
        let remote = Memory {
            lost_ack: Some(format!("{prefix}{name}")),
            ..Memory::default()
        };
        upload_versioned(&remote, &source, &HashSet::new(), &params)?;
        assert_eq!(remote.puts.load(Ordering::Relaxed), 2);
        assert_eq!(remote.gets.load(Ordering::Relaxed), 1);
        remote.put_new(
            &format!("{prefix}complete"),
            format!("sha256:{h}:1").as_bytes(),
        )?;
        verify_cloud_original(&remote, &params)?;
    }
    Ok(())
}

#[test]
fn flat_versioned_audits_use_three_lists_and_zero_gets_at_scale() -> Result<()> {
    for count in [100_usize, 1000] {
        let remote = Memory::default();
        for index in 0..count {
            let h = hash(&index.to_le_bytes());
            let prefix = format!("vault/books/{h}/");
            let manifest =
                serde_json::json!({"version":2,"hash":h,"size":524291,"chunkSize":524288});
            remote.seed(
                &format!("{prefix}manifest.json"),
                &serde_json::to_vec(&manifest)?,
            );
            for name in ["0", "1", "complete"] {
                remote.seed(&format!("{prefix}{name}"), b"x");
            }
        }
        let control = SyncControl::default();
        let audit = audit_cloud_storage(&remote, &HashSet::new(), &control)?;
        assert_eq!(
            (audit.book_count, audit.total_book_chunks),
            (count, 2 * count)
        );
        assert_eq!(audit.estimated_book_bytes, count as u64 * 2 * (2 << 20));
        assert_eq!(remote.lists.lock().unwrap().values().sum::<usize>(), 3);
        assert_eq!(remote.gets.load(Ordering::Relaxed), 0);
        assert_eq!(
            cloud_original_bytes(&remote, &audit.books[0].hash, &control)?,
            524291
        );
        assert_eq!(remote.gets.load(Ordering::Relaxed), 1);
        let cancel = Arc::new(AtomicBool::new(false));
        let control = SyncControl {
            cancel: cancel.clone(),
            progress: Some(Arc::new(move |update| {
                if update.completed_items == 7 {
                    cancel.store(true, Ordering::Release);
                }
            })),
        };
        assert!(
            audit_cloud_storage(&remote, &HashSet::new(), &control)
                .unwrap_err()
                .is::<SyncCancelled>()
        );
        assert_eq!(remote.list_count("vault/book-deletions/"), 1);
        assert_eq!(remote.gets.load(Ordering::Relaxed), 1);
        assert!(
            cloud_original_bytes(&remote, &audit.books[0].hash, &control)
                .unwrap_err()
                .is::<SyncCancelled>()
        );
    }
    Ok(())
}

#[test]
fn book_pools_overlap_without_multiplying_chunk_workers() -> Result<()> {
    let hashes: Vec<_> = (0..9).map(|i| hash(&[i])).collect();
    let token = "b".repeat(32);
    let control = SyncControl::default();
    for requested in [1, 2, 3, 12] {
        let expected = requested.min(
            if ps_sync_byos::default_network_config().weak_network_mode {
                2
            } else {
                4
            },
        );
        for prune in [false, true] {
            let remote = Memory {
                wait_for_chunks: expected,
                ..Memory::default()
            };
            for h in &hashes {
                remote.seed(&format!("vault/books/{h}/0"), b"x");
                if !prune {
                    reserve_delete(&remote, h, &token)?;
                }
            }
            if prune {
                let report = prune_cloud_orphans(
                    &remote,
                    &HashSet::new(),
                    PruneOptions {
                        control: control.clone(),
                        concurrency: requested,
                    },
                )?;
                assert_eq!(report.removed_chunks, hashes.len());
            } else {
                let mut requests: Vec<_> = hashes
                    .iter()
                    .map(|hash| ReservedDelete {
                        hash,
                        size: 1,
                        token: &token,
                    })
                    .collect();
                requests.push(ReservedDelete {
                    hash: &hashes[0],
                    size: 1,
                    token: &token,
                });
                let results = finish_deletes_controlled(&remote, &requests, requested, &control)?;
                assert_eq!(results.len(), requests.len());
                for result in results {
                    assert_eq!(result?, std::slice::from_ref(&token));
                }
                let first = format!("vault/books/{}/0", hashes[0]);
                assert_eq!(
                    remote
                        .deletes
                        .lock()
                        .unwrap()
                        .iter()
                        .filter(|key| **key == first)
                        .count(),
                    1
                );
            }
            assert_eq!(remote.workers.lock().unwrap().len(), expected);
        }
    }
    Ok(())
}

#[test]
fn batch_deletes_keep_order_and_preserve_pending_on_failure_and_cancel() -> Result<()> {
    let hashes: Vec<_> = (0..12).map(|i| hash(&[i])).collect();
    let tokens: Vec<_> = (0..12).map(|i| format!("{i:032x}")).collect();
    let requests: Vec<_> = hashes
        .iter()
        .zip(&tokens)
        .map(|(hash, token)| ReservedDelete {
            hash,
            size: 1,
            token,
        })
        .collect();
    let remote = Memory {
        fail_delete: Some(format!("vault/books/{}/0", hashes[2])),
        ..Memory::default()
    };
    for req in &requests {
        reserve_delete(&remote, req.hash, req.token)?;
        remote.seed(&format!("vault/books/{}/0", req.hash), b"x");
    }
    let results = finish_deletes_controlled(&remote, &requests, 3, &SyncControl::default())?;
    assert_eq!(results.len(), requests.len());
    for (i, result) in results.into_iter().enumerate() {
        if i == 2 {
            assert!(result.is_err());
        } else {
            assert_eq!(result?, std::slice::from_ref(&tokens[i]));
        }
    }
    assert_eq!(
        book_deletions(&remote)?[&hashes[2]].pending,
        [tokens[2].clone()]
    );
    for prune in [false, true] {
        let remote = Memory::default();
        for req in &requests {
            remote.seed(&format!("vault/books/{}/0", req.hash), b"x");
            if !prune {
                reserve_delete(&remote, req.hash, req.token)?;
            }
        }
        let control = cancel_on_first_delete();
        if prune {
            let err = prune_cloud_orphans(
                &remote,
                &HashSet::new(),
                PruneOptions {
                    control,
                    concurrency: 2,
                },
            )
            .unwrap_err();
            assert!(err.is::<SyncCancelled>());
        } else {
            let results = finish_deletes_controlled(&remote, &requests, 2, &control)?;
            assert_eq!(results.len(), requests.len());
            assert!(
                results
                    .into_iter()
                    .all(|r| r.unwrap_err().is::<SyncCancelled>())
            );
            assert!(
                book_deletions(&remote)?
                    .values()
                    .all(|state| state.pending.len() == 1)
            );
        }
        let deleted = remote
            .deletes
            .lock()
            .unwrap()
            .iter()
            .filter(|key| key.ends_with("/0"))
            .count();
        assert!((1..=2).contains(&deleted));
    }
    Ok(())
}

#[test]
fn prune_aggregates_bad_manifests_but_finishes_independent_books() -> Result<()> {
    let remote = Memory::default();
    let mut bad = [hash(b"b"), hash(b"a")];
    bad.sort();
    for h in &bad {
        remote.seed(&format!("vault/books/{h}/manifest.json"), b"{");
        remote.seed(&format!("vault/books/{h}/0"), b"x");
    }
    let good = format!("vault/books/{}/0", hash(b"good"));
    remote.seed(&good, b"x");
    let err = prune_cloud_orphans(&remote, &HashSet::new(), &SyncControl::default())
        .unwrap_err()
        .to_string();
    assert!(err.find(&bad[0]).unwrap() < err.find(&bad[1]).unwrap());
    assert!(!remote.has(&good));
    assert!(
        bad.iter()
            .all(|h| remote.has(&format!("vault/books/{h}/0")))
    );
    Ok(())
}
