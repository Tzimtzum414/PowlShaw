//! Local intent survives a restart, account switch, or removal from the shelf.
//! A peer only observes the markers. It never executes a remote delete request.
use super::*;
use ps_sync_byos::originals::{book_deletions, finish_delete_controlled, reserve_delete};
use ps_sync_byos::{SyncControl, SyncPhase, SyncProgressUpdate};
use std::collections::BTreeMap;

#[derive(Deserialize, serde::Serialize, PartialEq)]
pub(super) enum Deletion {
    Pending {
        identity: String,
        token: String,
        #[serde(default)]
        published: bool,
    },
    // No book data was touched. Only withdraw our own remote barrier.
    Withdrawn(String),
    PeerPending,
    Deleted(Vec<String>),
    Restoring(Vec<String>),
}

impl Deletion {
    pub(super) fn pending(&self) -> bool {
        matches!(self, Self::Pending { .. } | Self::PeerPending)
    }
}

// Even an inconsistent listing must never turn a book cleanup into an
// arbitrary object delete. Keep provider-specific prune guards intact.
pub(super) struct BookCloud<'a, C>(pub(super) &'a C);

fn book_path(path: &str) -> bool {
    ps_sync_byos::safe_cloud_path(path)
        && !path.contains("//")
        && (path.starts_with("vault/books/") || path.starts_with("vault/book-deletions/"))
}

impl<C: Cloud> Cloud for BookCloud<'_, C> {
    fn needs_prune_guard(&self) -> bool {
        self.0.needs_prune_guard()
    }

    fn has_new_barrier(&self, hash: &str) -> Result<bool> {
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid original digest"
        );
        self.0.has_new_barrier(hash)
    }

    fn collection(&self, path: &str) -> Result<()> {
        ensure!(book_path(path), "invalid book collection");
        self.0.collection(path)
    }

    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        // Storage audits count journal segments but never mutate them.
        ensure!(
            book_path(prefix)
                || (prefix.starts_with("vault/journals/") && ps_sync_byos::safe_cloud_path(prefix)),
            "invalid audit prefix"
        );
        let mut keys = self.0.list(prefix)?;
        keys.retain(|key| {
            key.starts_with(prefix) && ps_sync_byos::safe_cloud_path(key) && !key.contains("//")
        });
        Ok(keys)
    }

    fn put_new(&self, key: &str, body: &[u8]) -> Result<()> {
        ensure!(
            book_path(key) && key.starts_with("vault/book-deletions/"),
            "invalid deletion barrier"
        );
        self.0.put_new(key, body)
    }

    fn get(&self, key: &str) -> Result<Vec<u8>> {
        ensure!(book_path(key), "invalid book object");
        self.0.get(key)
    }

    fn delete(&self, key: &str) -> Result<()> {
        ensure!(book_path(key), "invalid book deletion");
        self.0.delete(key)
    }
}

type Records = BTreeMap<String, Deletion>;

fn warning_key(destination: &str, hash: &str) -> String {
    format!("byos_delete_warning:{destination}:{hash}")
}

fn clear_warning(p: &ps_db::Partition, destination: &str, hash: &str) -> Result<()> {
    p.db.execute(
        "DELETE FROM client_settings WHERE key=?",
        [warning_key(destination, hash)],
    )?;
    Ok(())
}

fn record_warning(
    p: &ps_db::Partition,
    destination: &str,
    hash: &str,
    error: &anyhow::Error,
) -> Result<()> {
    let failure = super::management::classify_failure(error, destination, "unknown", "deletion");
    // Store no object name, reservation, or raw transport error in the value.
    set(p, &warning_key(destination, hash), &failure)?;
    super::management::mark_deletion_partial();
    Ok(())
}

pub(super) fn pending_summary(p: &ps_db::Partition, destination: &str) -> Result<(usize, Vec<V>)> {
    let mut count = 0;
    let mut warnings = Vec::new();
    for (hash, record) in load(p, destination)? {
        if record.pending() {
            count += 1;
            if matches!(record, Deletion::Pending { .. }) && warnings.len() < super::attempts::LIMIT
            {
                let warning = get(p, &warning_key(destination, &hash), V::Null)?;
                if warning.is_object() {
                    warnings.push(warning);
                }
            }
        }
    }
    Ok((count, warnings))
}

fn key(destination: &str, hash: &str) -> String {
    format!("byos_delete:{destination}:{hash}")
}

pub(super) fn load(p: &ps_db::Partition, destination: &str) -> Result<Records> {
    let prefix = key(destination, "");
    let mut stmt =
        p.db.prepare("SELECT key,value FROM client_settings WHERE substr(key,1,length(?1))=?1")?;
    let mut rows = stmt.query([&prefix])?;
    let mut records = Records::new();
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        let value: String = row.get(1)?;
        records.insert(
            name.strip_prefix(&prefix).context("destination")?.into(),
            serde_json::from_str(&value)?,
        );
    }
    Ok(records)
}

pub(super) fn forget(p: &ps_db::Partition, destination: &str, hash: &str) -> Result<()> {
    p.db.execute(
        "DELETE FROM client_settings WHERE key IN (?1,?2)",
        [key(destination, hash), warning_key(destination, hash)],
    )?;
    Ok(())
}

fn confirm(p: &ps_db::Partition, destination: &str, hash: &str, deleted: &Deletion) -> Result<()> {
    let tx = p.db.unchecked_transaction()?;
    set(p, &key(destination, hash), &json!(deleted))?;
    clear_warning(p, destination, hash)?;
    tx.execute(
        "DELETE FROM client_settings WHERE substr(key,1,length(?1))=?1 AND substr(key,-length(?2))=?2",
        [format!("uploaded:{destination}:"), format!(":{hash}")],
    )?;
    tx.commit()?;
    Ok(())
}

fn finish(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
    identity: &str,
    token: &str,
    published: bool,
) -> Result<()> {
    let remote = &BookCloud(remote);
    let control = crate::sync::management::active_control();
    let cancelled = || control.as_ref().is_some_and(SyncControl::is_cancelled);
    if cancelled() {
        return Ok(());
    }
    let (hash, size) = book_identity(identity).context("invalid original identity")?;
    let report = |completed_items| {
        if let Some(ctrl) = &control {
            ctrl.emit(SyncProgressUpdate {
                completed_items,
                total_items: 1,
                ..crate::sync::management::sync_progress(SyncPhase::Pruning, "正在清理云端原书")
            });
        }
    };
    // Provider failures and cancellation leave the intent and uploaded bit intact.
    let delete = || -> Result<()> {
        report(0);
        if cancelled() {
            return Ok(());
        }
        if !published {
            reserve_delete(remote, hash, token)?;
            // Save the reservation even if cancellation arrived during the request.
            set(
                p,
                &key(destination, hash),
                &json!(Deletion::Pending {
                    identity: identity.into(),
                    token: token.into(),
                    published: true
                }),
            )?;
        }
        if cancelled() {
            return Ok(());
        }
        let markers = finish_delete_controlled(
            remote,
            hash,
            size,
            token,
            &control.clone().unwrap_or_default(),
        )?;
        if !cancelled() {
            confirm(p, destination, hash, &Deletion::Deleted(markers))?;
            report(1);
        }
        Ok(())
    };
    match &control {
        Some(ctrl) => ps_sync_byos::with_active_control(ctrl, delete),
        None => delete(),
    }
}

/// Persist only admitted requests. A stop must not enqueue untouched books. Only
/// sweeps run on workers. SQLite and confirmation stay on the owning thread.
pub(super) fn batch(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
    identities: &[&str],
    concurrency: usize,
) -> Result<BTreeMap<String, anyhow::Error>> {
    use ps_sync_byos::originals::{ReservedDelete, finish_deletes_tracked};
    use std::sync::atomic::{AtomicBool, Ordering};
    let control = management::active_control().unwrap_or_default();
    let remote = BookCloud(remote);
    let mut records = load(p, destination)?;
    let mut intents = BTreeMap::new();
    let mut fresh = std::collections::HashSet::new();
    set(p, ORIGINALS_DESTINATION, &json!(destination))?;
    for &identity in identities {
        control.check_cancelled()?;
        let Some((hash, size)) = book_identity(identity) else {
            continue;
        };
        if intents.contains_key(hash) {
            continue;
        }
        let (token, published) = match records.remove(hash) {
            Some(Deletion::Pending {
                token, published, ..
            }) => (token, published),
            _ => {
                fresh.insert(hash);
                (Uuid::new_v4().simple().to_string(), false)
            }
        };
        intents.insert(hash, (identity, size, token, published));
    }
    let mut errors = BTreeMap::new();
    let width = concurrency.clamp(
        1,
        if ps_sync_byos::default_network_config().weak_network_mode {
            2
        } else {
            4
        },
    );
    let ordered = intents.into_iter().collect::<Vec<_>>();
    let mut limited = false;
    for wave in ordered.chunks(width) {
        if control.is_cancelled() || limited {
            break;
        }
        let mut requests = Vec::new();
        for &(hash, (identity, size, ref token, published)) in wave {
            if control.is_cancelled() {
                break;
            }
            if !published {
                let tx = p.db.unchecked_transaction()?;
                clear_warning(p, destination, hash)?;
                set(
                    p,
                    &key(destination, hash),
                    &json!(Deletion::Pending {
                        identity: identity.into(),
                        token: token.clone(),
                        published: false
                    }),
                )?;
                tx.commit()?;
                if let Err(err) = reserve_delete(&remote, hash, token) {
                    if control.is_cancelled() && fresh.contains(hash) {
                        set(
                            p,
                            &key(destination, hash),
                            &json!(Deletion::Withdrawn(token.clone())),
                        )?;
                        break;
                    }
                    record_warning(p, destination, hash, &err)?;
                    limited =
                        super::management::parse_retry_after_seconds(&err).is_some_and(|s| s > 0);
                    errors.insert(hash.into(), err);
                    if limited {
                        break;
                    }
                    continue;
                }
                let intent = Deletion::Pending {
                    identity: identity.into(),
                    token: token.clone(),
                    published: true,
                };
                set(p, &key(destination, hash), &json!(intent))?;
            }
            requests.push(ReservedDelete { hash, size, token });
        }
        if limited {
            break;
        }
        let started = (0..requests.len())
            .map(|_| AtomicBool::new(false))
            .collect::<Vec<_>>();
        let results = finish_deletes_tracked(&remote, &requests, concurrency, &control, |i| {
            started[i].store(true, Ordering::Release)
        })?;
        for ((request, result), started) in requests.iter().zip(results).zip(started) {
            match result {
                Ok(markers) => confirm(p, destination, request.hash, &Deletion::Deleted(markers))?,
                Err(_)
                    if control.is_cancelled()
                        && !started.load(Ordering::Acquire)
                        && fresh.contains(request.hash) =>
                {
                    set(
                        p,
                        &key(destination, request.hash),
                        &json!(Deletion::Withdrawn(request.token.into())),
                    )?;
                }
                Err(err) if err.is::<SyncCancelled>() => {}
                Err(err) => {
                    limited |=
                        super::management::parse_retry_after_seconds(&err).is_some_and(|s| s > 0);
                    record_warning(p, destination, request.hash, &err)?;
                    errors.insert(request.hash.into(), err);
                }
            }
        }
    }
    Ok(errors)
}

#[cfg(test)]
pub(super) fn begin(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
    identity: &str,
) -> Result<()> {
    let (hash, _) = book_identity(identity).context("invalid original identity")?;
    let token = match load(p, destination)?.remove(hash) {
        Some(Deletion::Pending { token, .. }) => token,
        _ => Uuid::new_v4().simple().to_string(),
    };
    let tx = p.db.unchecked_transaction()?;
    set(p, ORIGINALS_DESTINATION, &json!(destination))?;
    clear_warning(p, destination, hash)?;
    set(
        p,
        &key(destination, hash),
        &json!(Deletion::Pending {
            identity: identity.into(),
            token: token.clone(),
            published: false,
        }),
    )?;
    tx.commit()?;
    finish(p, remote, destination, identity, &token, false)
}

// A new writer can be created even if only one segment was lost. Do not
// reverse a peer's explicit restore, or issue deletes on a peer's behalf.
pub(super) fn restore_after_wipe(
    p: &ps_db::Partition,
    remote: &impl Cloud,
    destination: &str,
    control: &SyncControl,
) -> Result<()> {
    let flag = state_key(destination, "restoreDeletions");
    if get(p, &flag, V::Null)? != true {
        return Ok(());
    }
    let remote = &BookCloud(remote);
    let records = load(p, destination)?;
    if records.values().any(|record| {
        matches!(
            record,
            Deletion::Deleted(_)
                | Deletion::Pending {
                    published: true,
                    ..
                }
        )
    }) {
        let cloud = book_deletions(remote)?;
        for (hash, record) in records {
            let tokens = match record {
                Deletion::Deleted(tokens) => tokens,
                // The reservation survived locally, but a wipe also removes
                // its .pending object. Preserve the exclusion for peers.
                Deletion::Pending {
                    published: true,
                    identity,
                    token,
                } => {
                    ensure!(
                        book_identity(&identity).is_some_and(|(actual, _)| actual == hash),
                        "invalid original identity"
                    );
                    vec![token]
                }
                _ => continue,
            };
            control.check_cancelled()?;
            ensure!(
                hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
                "invalid original digest"
            );
            if cloud.contains_key(&hash) {
                continue;
            }
            if let Some(bytes) =
                object_if_present(remote.get(&format!("vault/books/{hash}/complete")))?
            {
                ensure!(
                    book_identity(std::str::from_utf8(&bytes)?)
                        .is_some_and(|(actual, _)| actual == hash),
                    "original identity mismatch"
                );
                continue;
            }
            for token in tokens {
                control.check_cancelled()?;
                ensure!(
                    token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid deletion token"
                );
                let marker = format!("vault/book-deletions/{hash}.{token}");
                if object_if_present(remote.get(&marker))?.is_none() {
                    remote.put_new(&marker, b"deleted")?;
                }
            }
        }
    }
    set(p, &flag, &json!(false))
}

pub(super) fn reconcile(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
) -> Result<Records> {
    let cancelled = || crate::sync::management::active_control().is_some_and(|c| c.is_cancelled());
    for (hash, record) in load(p, destination)? {
        if cancelled() {
            return load(p, destination);
        }
        if let Deletion::Withdrawn(token) = &record {
            ensure!(
                hash.len() == 64
                    && token.len() == 32
                    && hash
                        .bytes()
                        .chain(token.bytes())
                        .all(|b| b.is_ascii_hexdigit()),
                "invalid deletion token"
            );
            let barrier = format!("vault/book-deletions/{hash}.{token}.pending");
            if object_if_present(remote.get(&barrier))?.is_some() {
                remote.delete(&barrier)?;
            }
            forget(p, destination, &hash)?;
            continue;
        }
        if let Deletion::Pending {
            identity,
            token,
            published,
        } = record
        {
            // A corrupted key/identity pair must not delete a different book.
            let result = match book_identity(&identity) {
                Some((actual, _)) if actual == hash.as_str() => {
                    finish(p, remote, destination, &identity, &token, published)
                }
                _ => Err(anyhow::anyhow!("invalid original identity")),
            };
            if let Err(error) = result {
                if error.is::<ps_sync_byos::SyncCancelled>() {
                    return Err(error);
                }
                // finish may already have persisted published=true. Never
                // overwrite that state with our pre-request copy on failure.
                if record_warning(p, destination, &hash, &error).is_err()
                    || super::management::parse_retry_after_seconds(&error).is_some_and(|s| s > 0)
                {
                    return Err(error);
                }
            }
        }
    }
    let mut local = load(p, destination)?;
    if cancelled() {
        return Ok(local);
    }
    let remote = &BookCloud(remote);
    let cloud = book_deletions(remote)?;
    // A missing tombstone alone could also mean the folder was wiped.
    // Require a completed re-upload before releasing a local exclusion.
    if local.iter().any(|(hash, state)| {
        matches!(state, Deletion::Deleted(_) | Deletion::PeerPending) && !cloud.contains_key(hash)
    }) {
        for book in originals(p)? {
            if cancelled() {
                return load(p, destination);
            }
            let Some((hash, _)) = book_identity(&book.identity) else {
                continue;
            };
            if matches!(
                local.get(hash),
                Some(Deletion::Deleted(_) | Deletion::PeerPending)
            ) && !cloud.contains_key(hash)
                && original_available(
                    remote.get(&format!("vault/books/{hash}/complete")),
                    &book.identity,
                )?
            {
                forget(p, destination, hash)?;
            }
        }
    }
    for (hash, remote) in cloud {
        if cancelled() {
            return load(p, destination);
        }
        let current = local.remove(&hash);
        if matches!(current, Some(Deletion::Pending { .. })) {
            continue;
        }
        if !remote.pending.is_empty() {
            set(p, &key(destination, &hash), &json!(Deletion::PeerPending))?;
        } else if !matches!(&current, Some(Deletion::Restoring(tokens)) if remote.markers.iter().all(|t| tokens.contains(t)))
        {
            let deleted = Deletion::Deleted(remote.markers);
            if current.as_ref() != Some(&deleted) {
                confirm(p, destination, &hash, &deleted)?;
            }
        }
    }
    load(p, destination)
}

// Legacy single-book toggles send only the new list. Bind that delta to the
// actual inventory displayed, including its destination and tombstone tokens.
fn inventory_key(destination: &str) -> String {
    format!("byos_exclusion_inventory:{destination}")
}

pub(super) fn record_inventory(
    p: &ps_db::Partition,
    policy: &SyncPolicy,
    records: &Records,
) -> Result<()> {
    let destination = get(p, ORIGINALS_DESTINATION, V::Null)?;
    let key = inventory_key(destination.as_str().context("destination")?);
    let snapshot = json!({"ids":policy.excluded_book_ids,"records":records});
    if get(p, &key, V::Null)? != snapshot {
        set(p, &key, &snapshot)?;
    }
    Ok(())
}

pub(super) fn apply_policy(p: &ps_db::Partition, policy: &mut SyncPolicy, input: &V) -> Result<()> {
    let explicit = input["restoreBookId"].as_str();
    let Some(destination) = get(p, ORIGINALS_DESTINATION, V::Null)?
        .as_str()
        .map(str::to_owned)
    else {
        ensure!(explicit.is_none(), "no destination");
        return Ok(());
    };
    let records = load(p, &destination)?;
    if records.is_empty() {
        ensure!(explicit.is_none(), "no deletion");
        return Ok(());
    }
    let previous = SyncPolicy::load(p)?;
    let snapshot = get(p, &inventory_key(&destination), V::Null)?;
    let legacy_removal = snapshot["ids"].as_array().and_then(|ids| {
        let excluded = &policy.excluded_book_ids;
        if input.as_object()?.len() != 1
            || input.get("excludedBookIds").is_none()
            || ids.len() != excluded.len() + 1
        {
            return None;
        }
        let mut removed = ids
            .iter()
            .filter_map(V::as_str)
            .filter(|id| !excluded.contains(*id));
        let id = removed.next()?;
        removed.next().is_none().then_some(id)
    });
    let mut restored = false;
    if let Some(id) = explicit {
        policy.excluded_book_ids.remove(id);
    }
    for book in originals(p)? {
        let Some((hash, _)) = book_identity(&book.identity) else {
            continue;
        };
        let Some(record) = records.get(hash) else {
            continue;
        };
        if !policy.excluded_book_ids.contains(&book.id) {
            if let Deletion::Deleted(tokens) = record {
                if explicit != Some(book.id.as_str())
                    && !(legacy_removal == Some(book.id.as_str())
                        && snapshot["records"][hash] == json!(record))
                {
                    continue;
                }
                restored = true;
                set(
                    p,
                    &key(&destination, hash),
                    &json!(Deletion::Restoring(tokens.clone())),
                )?;
            }
        } else if input.get("excludedBookIds").is_none() {
            continue;
        } else if let Deletion::Restoring(tokens) = record {
            set(
                p,
                &key(&destination, hash),
                &json!(Deletion::Deleted(tokens.clone())),
            )?;
        } else if !previous.excluded_book_ids.contains(&book.id) {
            policy.excluded_book_ids.remove(&book.id);
        }
    }
    ensure!(
        explicit.is_none() || restored,
        "unknown or pending deletion"
    );
    if restored {
        p.db.execute(
            "DELETE FROM client_settings WHERE key=?",
            [inventory_key(&destination)],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Default)]
    struct TestCloud {
        keys: Mutex<Vec<String>>,
        unavailable: AtomicBool,
        limited: AtomicBool,
    }

    impl Cloud for TestCloud {
        fn list(&self, _: &str) -> Result<Vec<String>> {
            // Deliberately overbroad. The cleanup boundary must filter results.
            Ok(self.keys.lock().unwrap().clone())
        }

        fn get(&self, _: &str) -> Result<Vec<u8>> {
            Err(ps_sync_byos::CloudObjectMissing.into())
        }

        fn put_new(&self, name: &str, _: &[u8]) -> Result<()> {
            self.keys.lock().unwrap().push(name.into());
            Ok(())
        }

        fn delete(&self, name: &str) -> Result<()> {
            if self.limited.load(Ordering::Relaxed) {
                anyhow::bail!("cloud HTTP 429 Retry-After: 600");
            }
            if self.unavailable.load(Ordering::Relaxed) {
                anyhow::bail!("cloud HTTP 503");
            }
            self.keys.lock().unwrap().retain(|key| key != name);
            Ok(())
        }
    }

    #[test]
    fn failed_sweep_preserves_published_intent_until_successful_retry() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = ps_db::Partition::open(&root.path().join("partition"), "device")?;
        p.db.execute_batch(
            "CREATE TABLE IF NOT EXISTS client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT",
        )?;
        let cloud = TestCloud::default();
        let hash = "a".repeat(64);
        let destination = "test";
        let marker = key(destination, &hash);
        let pending = Deletion::Pending {
            identity: format!("sha256:{hash}:1"),
            token: Uuid::new_v4().simple().to_string(),
            published: false,
        };
        set(&p, &marker, &json!(pending))?;
        let uploaded = format!("uploaded:{destination}:book:{hash}");
        set(&p, &uploaded, &json!(true))?;
        let asset = format!("vault/assets/v1/fonts/{hash}/0");
        cloud.put_new(&asset, &[])?;
        cloud.unavailable.store(true, Ordering::Relaxed);
        let retry = || {
            ps_sync_byos::with_active_control(&SyncControl::default(), || {
                reconcile(&p, &cloud, destination)
            })
        };
        let records = retry()?;
        assert!(matches!(
            records[&hash],
            Deletion::Pending {
                published: true,
                ..
            }
        ));
        assert_eq!(get(&p, &uploaded, V::Null)?, true);
        let (count, warnings) = pending_summary(&p, destination)?;
        assert_eq!(count, 1);
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0]["code"], "service_unavailable");
        assert_eq!(warnings[0]["httpStatus"], 503);
        assert_eq!(warnings[0]["retryable"], true);
        assert!(!warnings[0].to_string().contains(&hash));
        assert_eq!(pending_summary(&p, "other")?, (0, Vec::new()));

        cloud.unavailable.store(false, Ordering::Relaxed);
        cloud.limited.store(true, Ordering::Relaxed);
        let err = retry().err().expect("rate limit must reach the attempt");
        assert_eq!(
            super::super::management::parse_retry_after_seconds(&err),
            Some(600)
        );
        assert!(load(&p, destination)?[&hash].pending());
        cloud.limited.store(false, Ordering::Relaxed);
        assert!(matches!(retry()?[&hash], Deletion::Deleted(_)));
        assert!(get(&p, &uploaded, V::Null)?.is_null());
        assert!(get(&p, &warning_key(destination, &hash), V::Null)?.is_null());
        assert!(cloud.keys.lock().unwrap().contains(&asset));
        Ok(())
    }

    #[test]
    fn book_boundary_rejects_assets_traversal_and_journal_mutations() -> Result<()> {
        let cloud = TestCloud::default();
        let guarded = BookCloud(&cloud);
        for key in [
            "vault/assets/v1/dictionaries/a",
            "vault/assets/v1/fonts/b",
            "vault/books/a/../../assets/v1/fonts/b",
            "vault/book-deletions/../assets/v1/dictionaries/a",
            "vault/journals/a/1.ndjson",
        ] {
            assert!(guarded.delete(key).is_err());
            assert!(guarded.put_new(key, &[]).is_err());
            assert!(guarded.collection(key).is_err());
        }
        assert!(cloud.keys.lock().unwrap().is_empty());
        Ok(())
    }
}
