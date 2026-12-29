use anyhow::{Result, ensure};
use ps_sync_byos::{
    Cloud, CloudBackend, CloudObjectMissing, GoogleDriveRemote, MAX_SEGMENT, Remote, SyncCancelled,
    SyncControl, SyncPhase, SyncProgressUpdate,
    originals::{
        ChunkTransferParams, DEFAULT_CHUNK_CONCURRENCY, audit_cloud_storage, begin_restore,
        book_deletions, download_chunks_resumable, finish_delete, prune_cloud_orphans,
        reserve_delete, restore_original, upload_allowed, upload_chunks_resumable,
    },
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs, io,
    sync::{
        Arc, Mutex,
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
    cancel_put: bool,
    protect_after_delete: Option<String>,
    fail_lookup: bool,
    replace_chunk: Option<String>,
    prefix_lists: AtomicUsize,
}

impl Memory {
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
        if self.replace_chunk.as_deref() == Some(prefix)
            && self.prefix_lists.fetch_add(1, Ordering::Relaxed) == 1
        {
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
        Ok(keys.into_iter().collect())
    }

    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        let attempt = self.puts.fetch_add(1, Ordering::Relaxed);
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
        Ok(())
    }

    fn get(&self, key: &str) -> Result<Vec<u8>> {
        self.gets.fetch_add(1, Ordering::Relaxed);
        ensure!(!self.fail_lookup, "lookup unavailable");
        self.objects
            .lock()
            .expect("objects")
            .get(key)
            .cloned()
            .ok_or_else(|| CloudObjectMissing.into())
    }

    fn delete(&self, key: &str) -> Result<()> {
        let mut objects = self.objects.lock().expect("objects");
        objects.remove(key);
        if let Some(protected) = &self.protect_after_delete {
            objects.insert(protected.clone(), vec![]);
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
fn retries_only_unambiguous_transient_upload_failures() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("original");
    fs::write(&path, b"x")?;
    for (failure, cancel, attempts) in [
        (Some(io::ErrorKind::ConnectionRefused), false, 2),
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
fn a_late_complete_pending_or_restore_stops_the_next_delete() -> Result<()> {
    let h = hash(b"book");
    let marker = format!("vault/book-deletions/{h}.{}", "f".repeat(32));
    let prefix = format!("vault/books/{h}/");
    for barrier in [
        format!("{prefix}complete"),
        format!("{marker}.pending"),
        format!("{marker}.restoring"),
    ] {
        let remote = Memory {
            protect_after_delete: Some(barrier.clone()),
            ..Memory::default()
        };
        remote.seed(&format!("{prefix}0"), b"a");
        remote.seed(&format!("{prefix}1"), b"b");
        let report = prune_cloud_orphans(&remote, &HashSet::new(), &SyncControl::default())?;
        assert_eq!(report.removed_chunks, 1);
        assert_eq!(report.skipped_active, 1);
        assert!(remote.has(&format!("{prefix}1")));
        assert!(remote.has(&barrier));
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
