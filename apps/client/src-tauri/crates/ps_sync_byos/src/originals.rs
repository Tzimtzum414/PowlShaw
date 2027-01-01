//! A separate, flat collection keeps tombstones visible to WebDAV Depth: 1
//! listings and outside the prefix swept during chunk cleanup.
use crate::{
    Cloud, CloudObjectMissing, MAX_SEGMENT, SyncCancelled, SyncControl, SyncPhase,
    SyncProgressUpdate, valid_digest,
};
use anyhow::{Context, Result, ensure};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs::File,
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::Instant,
};

const PREFIX: &str = "vault/book-deletions/";

#[derive(Default)]
pub struct BookDeletion {
    pub pending: Vec<String>,
    pub markers: Vec<String>,
    restoring: Vec<String>,
    uploading: bool,
    pruning: bool,
}

fn valid_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn book_deletions(remote: &impl Cloud) -> Result<BTreeMap<String, BookDeletion>> {
    remote.collection(PREFIX)?;
    list_deletions(remote)
}

fn list_deletions(remote: &impl Cloud) -> Result<BTreeMap<String, BookDeletion>> {
    let mut result = deletion_states(remote)?;
    result.retain(|_, entry| !entry.markers.is_empty() || !entry.pending.is_empty());
    Ok(result)
}

// Independent immutable names per writer. The high half expires abandoned
// reservations without GETs or provider-specific file timestamps.
fn reservation(hash: &str, kind: &str, lifetime: i64) -> (String, i64) {
    use std::hash::{BuildHasher, RandomState};
    let expires = time::OffsetDateTime::now_utc().unix_timestamp() + lifetime;
    let nonce = RandomState::new().hash_one(hash);
    (
        format!("{PREFIX}{hash}.{expires:016x}{nonce:016x}.{kind}"),
        expires,
    )
}

fn active(token: &str) -> bool {
    valid_hex(token, 32)
        && i64::from_str_radix(&token[..16], 16)
            .is_ok_and(|expires| expires > time::OffsetDateTime::now_utc().unix_timestamp())
}

pub(crate) fn active_barrier(suffix: &str) -> bool {
    suffix.split_once('.').is_some_and(|(token, state)| {
        matches!(state, "pending" | "restoring") || (state == "uploading" && active(token))
    })
}

// A standalone restore reservation still protects chunks during an audit.
fn deletion_states(remote: &impl Cloud) -> Result<BTreeMap<String, BookDeletion>> {
    let mut result = BTreeMap::<String, BookDeletion>::new();
    for key in remote.list(PREFIX)? {
        let Some((hash, suffix)) = key.strip_prefix(PREFIX).and_then(|s| s.split_once('.')) else {
            continue;
        };
        let (token, state) = suffix.split_once('.').unwrap_or((suffix, ""));
        if !valid_hex(hash, 64) || !valid_hex(token, 32) {
            continue;
        }
        match state {
            "" if suffix == token => result
                .entry(hash.into())
                .or_default()
                .markers
                .push(token.into()),
            "pending" => result
                .entry(hash.into())
                .or_default()
                .pending
                .push(token.into()),
            "uploading" if active(token) => result.entry(hash.into()).or_default().uploading = true,
            "pruning" if active(token) => result.entry(hash.into()).or_default().pruning = true,
            "restoring" => result
                .entry(hash.into())
                .or_default()
                .restoring
                .push(token.into()),
            _ => {}
        }
    }
    for entry in result.values_mut() {
        entry.markers.sort();
    }
    Ok(result)
}

fn sweep(remote: &impl Cloud, hash: &str, size: usize) -> Result<()> {
    let prefix = format!("vault/books/{hash}/");
    remote.delete(&format!("{prefix}complete"))?;
    for index in 0..size.div_ceil(MAX_SEGMENT) {
        remote.delete(&format!("{prefix}{index}"))?;
    }
    for key in remote.list(&prefix)? {
        if key.starts_with(&prefix) && !key.ends_with('/') {
            remote.delete(&key)?;
        }
    }
    Ok(())
}

// Publish the reservation first. Writers invalidate a running prune before
// touching any shared chunks. A stale guard never blocks a writer or retry.
fn invalidate_prune(remote: &impl Cloud, hash: &str) -> Result<()> {
    if remote.needs_prune_guard() {
        remote.delete(&format!("{PREFIX}{hash}.pruning"))?;
    }
    Ok(())
}

pub fn reserve_delete(remote: &impl Cloud, hash: &str, token: &str) -> Result<()> {
    ensure!(valid_hex(hash, 64) && valid_hex(token, 32));
    remote.collection(PREFIX)?;
    remote.put_new(&format!("{PREFIX}{hash}.{token}.pending"), b"pending")?;
    invalidate_prune(remote, hash)
}

pub fn finish_delete(
    remote: &impl Cloud,
    hash: &str,
    size: usize,
    token: &str,
) -> Result<Vec<String>> {
    finish_reserved_delete(remote, hash, token, &SyncControl::default(), || {
        sweep(remote, hash, size)
    })
}

/// Finish an existing reservation with bounded parallel chunk deletion.
pub fn finish_delete_controlled(
    remote: &(impl Cloud + Sync),
    hash: &str,
    size: usize,
    token: &str,
    control: &SyncControl,
) -> Result<Vec<String>> {
    crate::with_active_control(control, || {
        finish_reserved_delete(remote, hash, token, control, || {
            sweep_controlled(remote, hash, size, control, DEFAULT_CHUNK_CONCURRENCY)
        })
    })
}

fn sweep_controlled(
    remote: &(impl Cloud + Sync),
    hash: &str,
    size: usize,
    control: &SyncControl,
    concurrency: usize,
) -> Result<()> {
    let prefix = format!("{BOOKS}{hash}/");
    let complete = format!("{prefix}complete");
    control.check_cancelled()?;
    remote.delete(&complete)?;
    control.check_cancelled()?;
    // Keep the expected range implicit. Only unexpected children need
    // storage after listing, even when the whole book is still present.
    let listing = remote.list(&prefix)?;
    let manifest_key = format!("{prefix}manifest.json");
    let chunk = if listing.contains(&manifest_key) {
        control.check_cancelled()?;
        // An explicit, reserved delete must remain possible even when a
        // corrupt manifest prevents upload and restore. Keep transport errors
        // fatal. The smallest supported chunk covers every possible layout.
        let bytes = remote.get(&manifest_key)?;
        parse_manifest(&bytes, hash, Some(size)).map_or(MAX_SEGMENT, |m| m.chunk_size)
    } else {
        MAX_SEGMENT
    };
    let count = size.div_ceil(chunk);
    let mut extra = BTreeSet::new();
    for key in listing {
        control.check_cancelled()?;
        let Some(name) = key.strip_prefix(&prefix) else {
            continue;
        };
        if name != "complete"
            && !key.ends_with('/')
            && !chunk_index(name).is_some_and(|index| index < count)
        {
            extra.insert(key);
        }
    }

    let total = count + extra.len();
    let expected = (0..count).map(|index| format!("{prefix}{index}"));
    let keys = Mutex::new(expected.chain(extra));
    let update = progress(SyncPhase::Pruning, total, "Deleting original");
    control.emit(update.clone());
    let progress = Mutex::new((update, Instant::now()));
    let width = worker_width(
        concurrency,
        crate::default_network_config().weak_network_mode,
    );
    let consume = |stopped: &dyn Fn() -> bool| {
        loop {
            if stopped() {
                return Ok(());
            }
            control.check_cancelled()?;
            let key = keys
                .lock()
                .map_err(|_| anyhow::anyhow!("delete queue unavailable"))?
                .next();
            let Some(key) = key else { return Ok(()) };
            control.check_cancelled()?;
            remote.delete(&key)?;
            let mut state = progress
                .lock()
                .map_err(|_| anyhow::anyhow!("progress unavailable"))?;
            control.check_cancelled()?;
            let (update, last) = &mut *state;
            update.completed_items += 1;
            if update.completed_items == 1
                || update.completed_items == total
                || last.elapsed().as_millis() >= 100
            {
                control.emit(update.clone());
                *last = Instant::now();
            }
        }
    };
    if width == 1 {
        consume(&|| false)
    } else {
        run_workers(control, 0..width.min(total), |_, stopped| consume(stopped))
    }
}

/// A durable pending intent, already published with reserve_delete. Keep DB
/// access on the caller's thread and confirm only successful result slots.
pub struct ReservedDelete<'a> {
    pub hash: &'a str,
    pub size: usize,
    pub token: &'a str,
}

/// Group by hash so two intents for the same book cannot race. Keep the
/// caller's order even when requests finish out of order or are cancelled.
pub fn finish_deletes_controlled(
    remote: &(impl Cloud + Sync),
    requests: &[ReservedDelete<'_>],
    concurrency: usize,
    control: &SyncControl,
) -> Result<Vec<Result<Vec<String>>>> {
    finish_deletes_tracked(remote, requests, concurrency, control, |_| {})
}

/// Notify the owner before each book's first destructive request. A reservation
/// that never reached this point can be withdrawn without resuming the sweep.
pub fn finish_deletes_tracked(
    remote: &(impl Cloud + Sync),
    requests: &[ReservedDelete<'_>],
    concurrency: usize,
    control: &SyncControl,
    started: impl Fn(usize) + Sync,
) -> Result<Vec<Result<Vec<String>>>> {
    let mut groups = Vec::<Vec<usize>>::new();
    let mut by_hash = BTreeMap::new();
    for (index, request) in requests.iter().enumerate() {
        let group = by_hash.entry(request.hash).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[*group].push(index);
    }
    let width = worker_width(
        concurrency,
        crate::default_network_config().weak_network_mode,
    );
    let per_book = if groups.len() == 1 { width } else { 1 };
    let results: Vec<_> = requests.iter().map(|_| OnceLock::new()).collect();
    run_books(control, groups.len(), width, |group| {
        for &index in &groups[group] {
            control.check_cancelled()?;
            let ReservedDelete { hash, size, token } = requests[index];
            let result = finish_reserved_delete(remote, hash, token, control, || {
                control.check_cancelled()?;
                started(index);
                sweep_controlled(remote, hash, size, control, per_book)
            });
            let _ = results[index].set(result);
        }
        Ok(())
    })?;
    Ok(results
        .into_iter()
        .map(|slot| {
            slot.into_inner()
                .unwrap_or_else(|| Err(SyncCancelled.into()))
        })
        .collect())
}

// Ordinary per-book failures belong in ordered result slots. A cancelled
// queue still returns already completed slots for durable local confirmation.
fn run_books(
    control: &SyncControl,
    count: usize,
    width: usize,
    task: impl Fn(usize) -> Result<()> + Sync,
) -> Result<()> {
    let cursor = AtomicUsize::new(0);
    let result = run_workers(control, 0..width.min(count), |_, stopped| {
        while !stopped() {
            control.check_cancelled()?;
            let index = cursor.fetch_add(1, Ordering::Relaxed);
            if index >= count {
                break;
            }
            task(index)?;
        }
        Ok(())
    });
    match result {
        Err(e) if e.is::<SyncCancelled>() && control.is_cancelled() => Ok(()),
        other => other,
    }
}

fn finish_reserved_delete(
    remote: &impl Cloud,
    hash: &str,
    token: &str,
    control: &SyncControl,
    sweep: impl FnOnce() -> Result<()>,
) -> Result<Vec<String>> {
    ensure!(valid_hex(hash, 64) && valid_hex(token, 32));
    control.check_cancelled()?;
    let marker = format!("{PREFIX}{hash}.{token}");
    let pending = format!("{marker}.pending");
    // Take over only intents observed BEFORE the sweep. A deletion started
    // later owns its own barrier. Leave ours until all peer cleanup succeeds.
    let mut observed = list_deletions(remote)?.remove(hash).unwrap_or_default();
    control.check_cancelled()?;
    // A peer may already have taken over this exact intent and subsequently
    // restored the book. Never recreate the old reservation on automatic retry.
    if !observed.pending.iter().any(|t| t == token) {
        if observed.markers.is_empty() {
            // Keep a local exclusion on folder loss. Reconciliation releases
            // it only if the peer's replacement is actually complete.
            observed.markers.push(token.into());
        }
        return Ok(observed.markers);
    }
    invalidate_prune(remote, hash)?;
    sweep()?;
    control.check_cancelled()?;
    remote.put_new(&marker, b"deleted")?;
    for prior in &observed.restoring {
        control.check_cancelled()?;
        remote.delete(&format!("{PREFIX}{hash}.{prior}.restoring"))?;
    }
    for peer in observed.pending.iter().filter(|t| *t != token) {
        control.check_cancelled()?;
        remote.delete(&format!("{PREFIX}{hash}.{peer}.pending"))?;
    }
    control.check_cancelled()?;
    remote.delete(&pending)?;
    observed.markers.push(token.into());
    observed.markers.sort();
    observed.markers.dedup();
    Ok(observed.markers)
}

impl BookDeletion {
    fn protects_chunks(&self) -> bool {
        self.uploading || !self.pending.is_empty() || !self.restoring.is_empty()
    }

    fn blocks(&self, acknowledged: &[String]) -> bool {
        !self.pending.is_empty() || self.markers.iter().any(|t| !acknowledged.contains(t))
    }
}

/// Reserve before the resume listing, through publication of complete.
/// A pruner could already have issued a DELETE. Don't reuse its chunks
/// until it finishes, even when we invalidated its next guard check.
pub fn with_upload_reservation<T>(
    remote: &impl Cloud,
    hash: &str,
    publish: impl FnOnce(i64) -> Result<T>,
) -> Result<T> {
    ensure!(valid_digest(hash));
    remote.collection(PREFIX)?;
    let (key, expires) = reservation(hash, "uploading", 24 * 60 * 60);
    remote.put_new(&key, b"uploading")?;
    invalidate_prune(remote, hash)?;
    let state = deletion_states(remote)?
        .remove(hash)
        .context("upload reservation missing")?;
    if state.pruning {
        remote.delete(&key)?;
        anyhow::bail!("original pruning in progress; retry upload");
    }
    ensure!(state.uploading, "upload reservation expired");
    // On interruption protect resumable chunks until expiry.
    let result = publish(expires)?;
    remote.delete(&key)?;
    Ok(result)
}

/// A restore announces its acknowledged generation before writing any shared
/// chunks. A stale uploader must never sweep a peer's authorized restoration.
pub fn begin_restore(remote: &impl Cloud, hash: &str, tokens: &[String]) -> Result<()> {
    ensure!(valid_hex(hash, 64));
    for token in tokens {
        ensure!(valid_hex(token, 32));
        remote.put_new(&format!("{PREFIX}{hash}.{token}.restoring"), b"restoring")?;
        invalidate_prune(remote, hash)?;
    }
    Ok(())
}

pub fn upload_allowed(remote: &impl Cloud, hash: &str, tokens: &[String]) -> Result<bool> {
    Ok(!list_deletions(remote)?
        .get(hash)
        .is_some_and(|d| d.blocks(tokens)))
}

/// Reserve the cleanup window before rechecking the conflict. A restore that
/// starts later will see this pending marker before it can write any chunks.
pub fn discard_stale(
    remote: &impl Cloud,
    hash: &str,
    size: usize,
    tokens: &[String],
    claim: &str,
) -> Result<()> {
    ensure!(valid_hex(hash, 64) && valid_hex(claim, 32));
    let pending = format!("{PREFIX}{hash}.{claim}.pending");
    remote.put_new(&pending, b"pending")?;
    invalidate_prune(remote, hash)?;
    let mut state = list_deletions(remote)?.remove(hash).unwrap_or_default();
    if state.pending.iter().any(|t| t == claim) {
        state.pending.retain(|t| t != claim);
        if !state.pending.is_empty()
            || state
                .markers
                .iter()
                .any(|t| !tokens.contains(t) && !state.restoring.contains(t))
        {
            sweep(remote, hash, size)?;
        }
    }
    remote.delete(&pending)
}

/// Retire only the deletions the user acknowledged, after publishing complete.
pub fn restore_original(remote: &impl Cloud, hash: &str, tokens: &[String]) -> Result<()> {
    ensure!(valid_hex(hash, 64));
    for token in tokens {
        ensure!(valid_hex(token, 32));
        remote.delete(&format!("{PREFIX}{hash}.{token}"))?;
        remote.delete(&format!("{PREFIX}{hash}.{token}.restoring"))?;
    }
    Ok(())
}

const BOOKS: &str = "vault/books/";
const JOURNALS: &str = "vault/journals/";
pub const DEFAULT_CHUNK_CONCURRENCY: usize = 3;

/// Shared by both directions. A worker failure stops only its own batch.
#[derive(Clone, Copy)]
pub struct ChunkTransferParams<'a> {
    pub hash: &'a str,
    pub size: usize,
    pub concurrency: usize,
    pub control: &'a SyncControl,
    pub book_id: &'a str,
    pub book_title: &'a str,
}

impl<'a> ChunkTransferParams<'a> {
    pub fn new(
        hash: &'a str,
        size: usize,
        control: &'a SyncControl,
        book_id: &'a str,
        book_title: &'a str,
    ) -> Self {
        Self {
            hash,
            size,
            concurrency: DEFAULT_CHUNK_CONCURRENCY,
            control,
            book_id,
            book_title,
        }
    }

    fn width(&self) -> usize {
        self.width_for_network(crate::default_network_config().weak_network_mode)
    }

    fn width_for_network(&self, weak_network_mode: bool) -> usize {
        worker_width(self.concurrency, weak_network_mode)
    }
}

fn worker_width(requested: usize, weak: bool) -> usize {
    requested.clamp(1, if weak { 2 } else { 4 })
}

#[test]
fn weak_network_limits_both_transfer_directions_even_with_a_large_override() {
    let control = SyncControl::default();
    let mut params = ChunkTransferParams::new("", 0, &control, "", "");
    for (requested, normal, weak) in [(0, 1, 1), (1, 1, 1), (3, 3, 2), (usize::MAX, 4, 2)] {
        params.concurrency = requested;
        assert_eq!(params.width_for_network(false), normal);
        assert_eq!(params.width_for_network(true), weak);
    }
}

// Record the cause before signalling peers. In particular, a later worker's
// missing object must survive an earlier worker observing cancellation.
fn run_workers(
    control: &SyncControl,
    indices: std::ops::Range<usize>,
    task: impl Fn(usize, &dyn Fn() -> bool) -> Result<()> + Sync,
) -> Result<()> {
    control.check_cancelled()?;
    let failure = OnceLock::new();
    let stop = |error| {
        let _ = failure.set(error);
        // Worker failure stops only this batch. Only the user cancels the parent job.
    };
    let run = |index| {
        // Active transport controls are thread-local and are not inherited.
        if let Err(error) = crate::with_active_control(control, || {
            control.check_cancelled()?;
            task(index, &|| failure.get().is_some())
        }) {
            stop(error);
        }
    };
    thread::scope(|scope| {
        let mut handles = Vec::with_capacity(indices.len());
        for index in indices {
            if control.is_cancelled() || failure.get().is_some() {
                break;
            }
            match thread::Builder::new().spawn_scoped(scope, move || run(index)) {
                Ok(handle) => handles.push(handle),
                Err(error) => {
                    stop(error.into());
                    break;
                }
            }
        }
        for handle in handles {
            if handle.join().is_err() {
                stop(anyhow::anyhow!("chunk worker failed"));
            }
        }
    });
    if let Some(error) = failure.into_inner() {
        return Err(error);
    }
    control.check_cancelled()
}

fn chunk_index(name: &str) -> Option<usize> {
    match name.as_bytes() {
        b"0" => Some(0),
        [b'1'..=b'9', ..] => name
            .parse::<usize>()
            .ok()
            .filter(|&index| index < usize::MAX.div_ceil(MAX_SEGMENT)),
        _ => None,
    }
}

fn chunk_len(size: usize, index: usize, chunk: usize) -> usize {
    (size - index * chunk).min(chunk)
}

fn progress(phase: SyncPhase, total_items: usize, message: &str) -> SyncProgressUpdate {
    SyncProgressUpdate {
        phase,
        book_id: None,
        book_title: None,
        completed_items: 0,
        total_items,
        completed_bytes: 0,
        total_bytes: 0,
        bytes_per_sec: 0,
        message: message.into(),
    }
}

struct ChunkProgress {
    update: SyncProgressUpdate,
    started: Instant,
    resumed: u64,
}

impl ChunkProgress {
    fn new(phase: SyncPhase, params: &ChunkTransferParams<'_>, chunk: usize) -> Self {
        let message = if phase == SyncPhase::OriginalsUpload {
            "Uploading original"
        } else {
            "Downloading original"
        };
        let mut update = progress(phase, params.size.div_ceil(chunk), message);
        update.book_id = Some(params.book_id.into());
        update.book_title = Some(params.book_title.into());
        update.total_bytes = params.size as u64;
        Self {
            update,
            started: Instant::now(),
            resumed: 0,
        }
    }

    fn advance(&mut self, control: &SyncControl, bytes: usize) -> Result<()> {
        control.check_cancelled()?;
        self.record_transfer(control, bytes);
        control.check_cancelled()
    }

    fn record_transfer(&mut self, control: &SyncControl, bytes: usize) {
        self.update.completed_bytes += bytes as u64;
        self.update.completed_items += usize::from(bytes != 0);
        let elapsed = self.started.elapsed().as_secs_f64().max(0.001);
        self.update.bytes_per_sec =
            ((self.update.completed_bytes - self.resumed) as f64 / elapsed) as u64;
        control.emit(self.update.clone());
    }
}

// Retry only before a create. Resolve a lost ACK by exact readback, never a
// blind second PUT. Keep the original transport error on ambiguous absence.
fn put_chunk(remote: &impl Cloud, key: &str, buf: &[u8], control: &SyncControl) -> Result<()> {
    control.check_cancelled()?;
    if let Err(error) = remote.put_new(key, buf) {
        // A provider cooldown covers the confirmation GET as well as the PUT.
        if error.is::<SyncCancelled>()
            || crate::ByosFailure::retry_after_seconds(&error).is_some_and(|s| s > 0)
        {
            return Err(error);
        }
        let before_send = error
            .downcast_ref::<reqwest::Error>()
            .is_some_and(reqwest::Error::is_connect)
            || error.downcast_ref::<io::Error>().is_some_and(|e| {
                matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionRefused
                        | io::ErrorKind::NetworkUnreachable
                        | io::ErrorKind::HostUnreachable
                        | io::ErrorKind::NotConnected
                        | io::ErrorKind::WouldBlock
                        | io::ErrorKind::Interrupted
                )
            });
        if !before_send {
            control.check_cancelled()?;
            match remote.get(key) {
                Ok(saved) if saved == buf => return control.check_cancelled(),
                Err(e)
                    if e.is::<SyncCancelled>()
                        || crate::ByosFailure::retry_after_seconds(&e).is_some() =>
                {
                    return Err(e);
                }
                _ => {}
            }
            return Err(error);
        }
        control.check_cancelled()?;
        remote.put_new(key, buf)?;
    }
    Ok(())
}

/// Upload immutable chunks only. Publishing the complete marker stays with
/// the caller, after its deletion/restore checks.
pub fn upload_chunks_resumable(
    remote: &(impl Cloud + Sync),
    source: &Path,
    existing_keys: &HashSet<String>,
    params: &ChunkTransferParams<'_>,
) -> Result<()> {
    let manifest = source_manifest(source, params, MAX_SEGMENT)?;
    upload_chunks(remote, source, existing_keys, params, &manifest)
}

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u8,
    hash: String,
    size: usize,
    chunk_size: usize,
    // Additive v2 field. Older writers only pinned the layout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chunk_sha256: Option<Vec<String>>,
}

impl Manifest {
    fn check_chunk(&self, index: usize, bytes: &[u8]) -> Result<()> {
        ensure!(
            bytes.len() == chunk_len(self.size, index, self.chunk_size),
            "invalid original chunk size"
        );
        if let Some(hashes) = &self.chunk_sha256 {
            ensure!(
                crate::digest(bytes) == hashes[index],
                "original chunk digest mismatch"
            );
        }
        Ok(())
    }
}

fn read_manifest(remote: &impl Cloud, hash: &str, size: Option<usize>) -> Result<Manifest> {
    let body = remote.get(&format!("{BOOKS}{hash}/manifest.json"))?;
    parse_manifest(&body, hash, size)
}

fn parse_manifest(body: &[u8], hash: &str, size: Option<usize>) -> Result<Manifest> {
    let m: Manifest = serde_json::from_slice(body)?;
    ensure!(
        m.version == 2
            && m.hash == hash
            && size.is_none_or(|n| n == m.size)
            && matches!(m.chunk_size, 524288 | 2097152)
            && m.chunk_sha256.as_ref().is_none_or(|hashes| {
                hashes.len() == m.size.div_ceil(m.chunk_size)
                    && hashes.iter().all(|h| valid_digest(h))
            }),
        "invalid original manifest"
    );
    Ok(m)
}

fn download_manifest(remote: &impl Cloud, params: &ChunkTransferParams<'_>) -> Result<Manifest> {
    match read_manifest(remote, params.hash, Some(params.size)) {
        Err(e) if e.is::<CloudObjectMissing>() => Ok(Manifest {
            version: 1,
            hash: params.hash.into(),
            size: params.size,
            chunk_size: MAX_SEGMENT,
            chunk_sha256: None,
        }),
        other => other,
    }
}

// Verify the entire local source before creating any object or repairing a
// conflicting chunk. Re-check each buffer on its way to PUT to catch changes.
fn source_manifest(
    source: &Path,
    params: &ChunkTransferParams<'_>,
    chunk_size: usize,
) -> Result<Manifest> {
    params.control.check_cancelled()?;
    ensure!(valid_digest(params.hash), "invalid original digest");
    let mut file = File::open(source)?;
    ensure!(
        file.metadata()?.len() == params.size as u64,
        "original size changed"
    );
    let mut buf = vec![0; chunk_size.min(params.size)];
    let mut digest = Sha256::new();
    let mut hashes = Vec::new();
    for index in 0..params.size.div_ceil(chunk_size) {
        params.control.check_cancelled()?;
        let bytes = &mut buf[..chunk_len(params.size, index, chunk_size)];
        file.read_exact(bytes)?;
        digest.update(&*bytes);
        hashes.push(crate::digest(bytes));
    }
    ensure!(
        format!("{:x}", digest.finalize()) == params.hash,
        "original digest mismatch"
    );
    Ok(Manifest {
        version: if chunk_size == MAX_SEGMENT { 1 } else { 2 },
        hash: params.hash.into(),
        size: params.size,
        chunk_size,
        chunk_sha256: Some(hashes),
    })
}

/// Existing objects pin their chunk size across network changes. Never reinterpret
/// an unversioned prefix as v2, even if an earlier v1 writer was interrupted.
pub fn upload_versioned(
    remote: &(impl Cloud + Sync),
    source: &Path,
    keys: &HashSet<String>,
    params: &ChunkTransferParams<'_>,
) -> Result<()> {
    params.control.check_cancelled()?;
    ensure!(valid_digest(params.hash));
    let prefix = format!("{BOOKS}{}/", params.hash);
    let key = format!("{prefix}manifest.json");
    let manifest = if keys.contains(&key) {
        let previous = read_manifest(remote, params.hash, Some(params.size))?;
        let local = source_manifest(source, params, previous.chunk_size)?;
        ensure!(
            previous.chunk_sha256.is_none() || previous.chunk_sha256 == local.chunk_sha256,
            "invalid original manifest"
        );
        local
    } else if keys.iter().any(|k| {
        k.strip_prefix(&prefix)
            .is_some_and(|n| n == "complete" || chunk_index(n).is_some())
    }) {
        source_manifest(source, params, MAX_SEGMENT)?
    } else {
        let chunk_size = if crate::default_network_config().weak_network_mode {
            512 << 10
        } else {
            2 << 20
        };
        let manifest = source_manifest(source, params, chunk_size)?;
        put_chunk(
            remote,
            &key,
            &serde_json::to_vec(&manifest)?,
            params.control,
        )?;
        manifest
    };
    upload_chunks(remote, source, keys, params, &manifest)
}

fn upload_chunks(
    remote: &(impl Cloud + Sync),
    source: &Path,
    existing_keys: &HashSet<String>,
    params: &ChunkTransferParams<'_>,
    manifest: &Manifest,
) -> Result<()> {
    let ChunkTransferParams {
        hash,
        size,
        control,
        ..
    } = *params;
    control.check_cancelled()?;
    let chunk = manifest.chunk_size;
    let prefix = format!("{BOOKS}{hash}/");
    let mut progress = ChunkProgress::new(SyncPhase::OriginalsUpload, params, chunk);
    let count = progress.update.total_items;
    // Listings and even a valid manifest say nothing about the current
    // contents. Only a verified remote chunk counts towards resume progress.
    let present: Vec<_> = (0..count)
        .filter(|i| existing_keys.contains(&format!("{prefix}{i}")))
        .collect();
    // None = missing, Some(false) = confirmed damaged. Never delete on
    // ambiguous GET errors or a listing alone.
    let matches: Vec<_> = (0..count).map(|_| OnceLock::new()).collect();
    let cursor = AtomicUsize::new(0);
    run_workers(
        control,
        0..params.width().min(present.len()),
        |_, stopped| {
            while !stopped() {
                control.check_cancelled()?;
                let Some(&index) = present.get(cursor.fetch_add(1, Ordering::Relaxed)) else {
                    break;
                };
                let bytes = match remote.get(&format!("{prefix}{index}")) {
                    Ok(bytes) => bytes,
                    Err(e) if e.is::<CloudObjectMissing>() => continue,
                    Err(e) => return Err(e),
                };
                let _ = matches[index].set(manifest.check_chunk(index, &bytes).is_ok());
            }
            Ok(())
        },
    )?;
    for index in present {
        if matches[index].get() == Some(&true) {
            progress.update.completed_items += 1;
            progress.resumed += chunk_len(size, index, chunk) as u64;
        }
    }
    let complete = format!("{prefix}complete");
    if progress.update.completed_items != count && existing_keys.contains(&complete) {
        control.check_cancelled()?;
        remote.delete(&complete)?;
    }
    progress.update.completed_bytes = progress.resumed;
    progress.advance(control, 0)?;
    let workers = params.width().min(count - progress.update.completed_items);
    if workers == 0 {
        return Ok(());
    }
    let progress = Mutex::new(progress);
    let next = AtomicUsize::new(0);
    run_workers(control, 0..workers, |_, stopped| {
        let mut file = File::open(source)?;
        ensure!(
            file.metadata()?.len() == size as u64,
            "original size changed"
        );
        let mut buf = vec![0; size.min(chunk)];
        loop {
            control.check_cancelled()?;
            if stopped() {
                return Ok(());
            }
            let index = next.fetch_add(1, Ordering::Relaxed);
            if index >= count {
                return Ok(());
            }
            let key = format!("{prefix}{index}");
            let state = matches[index].get();
            if state == Some(&true) {
                continue;
            }
            let len = chunk_len(size, index, chunk);
            file.seek(SeekFrom::Start((index * chunk) as u64))?;
            file.read_exact(&mut buf[..len])?;
            manifest.check_chunk(index, &buf[..len])?;
            if state == Some(&false) {
                control.check_cancelled()?;
                remote.delete(&key)?;
            }
            put_chunk(remote, &key, &buf[..len], control)?;
            if state == Some(&false) {
                control.check_cancelled()?;
                manifest.check_chunk(index, &remote.get(&key)?)?;
            }
            // Increment and notify under the same lock to preserve callback order.
            progress
                .lock()
                .map_err(|_| anyhow::anyhow!("progress unavailable"))?
                .advance(control, len)?;
        }
    })
}

// The checkpoint is separate from the destination. Only consume an aligned
// prefix with our trailer, and never overwrite an unrelated file at this path.
const PARTIAL_TAG: &[u8] = b"PS-BYOS-PARTIAL-1";

fn resume_prefix(
    chunk: usize,
    path: &Path,
    output: &mut tempfile::NamedTempFile,
    digest: &mut Sha256,
    progress: &mut ChunkProgress,
    control: &SyncControl,
) -> Result<()> {
    let metadata = match path.symlink_metadata() {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return Ok(()),
    };
    let length = metadata.len().saturating_sub(PARTIAL_TAG.len() as u64);
    if length == 0 || length >= progress.update.total_bytes || !length.is_multiple_of(chunk as u64)
    {
        return Ok(());
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(length))?;
    let mut tag = [0; PARTIAL_TAG.len()];
    file.read_exact(&mut tag)?;
    if tag != PARTIAL_TAG {
        return Ok(());
    }
    file.rewind()?;
    let mut buf = vec![0; chunk];
    let chunks = length as usize / chunk;
    for _ in 0..chunks {
        control.check_cancelled()?;
        file.read_exact(&mut buf)?;
        output.write_all(&buf)?;
        digest.update(&buf);
    }
    drop(file);
    std::fs::remove_file(path)?;
    progress.resumed = length;
    progress.update.completed_items = chunks;
    progress.update.completed_bytes = length;
    Ok(())
}

/// Explicit, read-only verification. Never trust a local checkpoint or the
/// uploaded bit. Stream one chunk at a time, including for pre-manifest books.
pub fn verify_cloud_original(remote: &impl Cloud, params: &ChunkTransferParams<'_>) -> Result<()> {
    let control = params.control;
    crate::with_active_control(control, || {
        control.check_cancelled()?;
        ensure!(valid_digest(params.hash), "invalid original digest");
        let prefix = format!("{BOOKS}{}/", params.hash);
        let identity = format!("sha256:{}:{}", params.hash, params.size);
        let check_complete = || -> Result<()> {
            control.check_cancelled()?;
            ensure!(
                remote.get(&format!("{prefix}complete"))? == identity.as_bytes(),
                "original identity mismatch"
            );
            Ok(())
        };
        check_complete()?;
        control.check_cancelled()?;
        let layout = download_manifest(remote, params)?;
        let mut progress = ChunkProgress::new(SyncPhase::Auditing, params, layout.chunk_size);
        progress.update.message = "Verifying cloud original".into();
        progress.advance(control, 0)?;
        let mut digest = Sha256::new();
        for index in 0..progress.update.total_items {
            control.check_cancelled()?;
            let bytes = remote.get(&format!("{prefix}{index}"))?;
            layout.check_chunk(index, &bytes)?;
            digest.update(&bytes);
            progress.advance(control, bytes.len())?;
        }
        ensure!(
            format!("{:x}", digest.finalize()) == params.hash,
            "original digest mismatch"
        );
        check_complete()?;
        control.check_cancelled()
    })
}

/// Stage ordered batches beside the destination. An interrupted transfer can
/// reuse its whole chunks. Only the verified original replaces the destination.
pub fn download_versioned(
    remote: &(impl Cloud + Sync),
    dest: &Path,
    params: &ChunkTransferParams<'_>,
) -> Result<()> {
    params.control.check_cancelled()?;
    ensure!(valid_digest(params.hash));
    let layout = download_manifest(remote, params)?;
    let dir = dest.parent().context("transfer directory")?;
    let manifest = dir.join("manifest.json");
    let partial = dir.join("original.part");
    let bytes = serde_json::to_vec(&layout)?;
    ensure!(!partial.is_symlink() && !manifest.is_symlink() && !dest.is_symlink());
    if std::fs::read(&manifest).ok().as_deref() != Some(&bytes) {
        if partial.is_file() {
            std::fs::remove_file(&partial)?;
        }
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(&bytes)?;
        file.persist(&manifest).map_err(|e| e.error)?;
    }
    download_chunks(remote, dest, params, Some(&layout), Some(&partial))
}
pub fn download_chunks_resumable(
    remote: &(impl Cloud + Sync),
    dest: &Path,
    params: &ChunkTransferParams<'_>,
) -> Result<()> {
    download_chunks(remote, dest, params, None, None)
}
fn download_chunks(
    remote: &(impl Cloud + Sync),
    dest_path: &Path,
    params: &ChunkTransferParams<'_>,
    layout: Option<&Manifest>,
    checkpoint: Option<&Path>,
) -> Result<()> {
    let ChunkTransferParams {
        hash,
        size,
        control,
        ..
    } = *params;
    control.check_cancelled()?;
    ensure!(valid_digest(hash), "invalid original digest");
    let chunk = layout.map_or(MAX_SEGMENT, |m| m.chunk_size);
    let mut progress = ChunkProgress::new(SyncPhase::OriginalsDownload, params, chunk);
    let count = progress.update.total_items;
    let width = params.width();
    let parent = dest_path.parent().context("invalid original destination")?;
    let mut output = tempfile::NamedTempFile::new_in(parent)?;
    let mut digest = Sha256::new();
    let mut name = dest_path.as_os_str().to_owned();
    name.push(format!(".byos-{hash}.part"));
    let partial = checkpoint.unwrap_or_else(|| Path::new(&name));
    resume_prefix(
        chunk,
        partial,
        &mut output,
        &mut digest,
        &mut progress,
        control,
    )?;
    let result = (|| -> Result<()> {
        progress.advance(control, 0)?;
        for start in (progress.update.completed_items..count).step_by(width) {
            let end = (start + width).min(count);
            let batch: Vec<_> = (start..end).map(|_| OnceLock::new()).collect();
            let fetched = run_workers(control, start..end, |index, _| {
                let buf = remote.get(&format!("{BOOKS}{hash}/{index}"))?;
                if let Some(m) = layout {
                    m.check_chunk(index, &buf)?;
                } else {
                    ensure!(
                        buf.len() == chunk_len(size, index, chunk),
                        "invalid original chunk size"
                    );
                }
                // Exactly one writer per slot. Never checkpoint across a gap.
                let _ = batch[index - start].set(buf);
                Ok(())
            });
            // After a worker failure, flush only the
            // verified-length prefix before propagating that original error.
            let flushed = batch
                .into_iter()
                .map_while(OnceLock::into_inner)
                .try_for_each(|buf| -> Result<()> {
                    if fetched.is_ok() {
                        control.check_cancelled()?;
                    }
                    output.write_all(&buf)?;
                    digest.update(&buf);
                    progress.record_transfer(control, buf.len());
                    Ok(())
                });
            fetched?;
            flushed?;
            control.check_cancelled()?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let written = progress.update.completed_bytes;
        // Best effort only. Preserve the actual transfer error, especially cancellation.
        if written > 0
            && written < size as u64
            && output
                .as_file()
                .metadata()
                .is_ok_and(|m| m.len() == written)
            && output.write_all(PARTIAL_TAG).is_ok()
        {
            let _ = output.persist_noclobber(partial);
        }
        return Err(error);
    }
    ensure!(
        progress.update.completed_bytes == size as u64,
        "original size mismatch"
    );
    ensure!(
        format!("{:x}", digest.finalize()) == hash,
        "original digest mismatch"
    );
    output.as_file().sync_all()?;
    control.check_cancelled()?;
    output.persist(dest_path).map_err(|e| e.error)?;
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudBookEntry {
    pub hash: String,
    pub complete: bool,
    pub chunk_count: usize,
    pub estimated_bytes: u64,
    pub has_deletion_marker: bool,
    pub has_pending_delete: bool,
    pub is_orphan: bool,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStorageAudit {
    pub journal_segment_count: usize,
    pub book_count: usize,
    pub complete_book_count: usize,
    pub orphan_book_count: usize,
    pub orphan_chunk_count: usize,
    /// Unfinished deletion intents without a complete book or active restore.
    /// Listings carry no timestamps, so these are informational only.
    pub stale_pending_deletions: usize,
    pub total_book_chunks: usize,
    pub estimated_book_bytes: u64,
    pub estimated_orphan_bytes: u64,
    pub books: Vec<CloudBookEntry>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanPruneReport {
    pub removed_chunks: usize,
    /// Deletion markers are durable tombstones and must survive pruning.
    pub removed_markers: usize,
    pub freed_estimated_bytes: u64,
    pub skipped_active: usize,
}

// WebDAV lists direct children. Flat storage may also return the same
// segments under several prefixes, so count each path once.
fn journal_count(remote: &impl Cloud, control: &SyncControl) -> Result<usize> {
    let mut pending = vec![JOURNALS.to_owned()];
    let mut seen = HashSet::new();
    let mut count = 0;
    while let Some(prefix) = pending.pop() {
        control.check_cancelled()?;
        for key in remote.list(&prefix)? {
            control.check_cancelled()?;
            if key.len() <= prefix.len()
                || !key.starts_with(&prefix)
                || !crate::safe_cloud_path(&key)
                || !seen.insert(key.clone())
            {
                continue;
            }
            if key.ends_with(".ndjson") {
                count += 1;
            } else if key.ends_with('/') {
                pending.push(key);
            }
        }
    }
    Ok(count)
}

#[derive(Default)]
struct BookObjects {
    complete: bool,
    versioned: bool,
    chunks: BTreeSet<usize>,
}

impl BookObjects {
    fn list_children(
        &mut self,
        remote: &impl Cloud,
        prefix: &str,
        control: &SyncControl,
    ) -> Result<()> {
        for key in remote.list(prefix)? {
            control.check_cancelled()?;
            if let Some(name) = key.strip_prefix(prefix) {
                self.record(name);
            }
        }
        Ok(())
    }

    fn record(&mut self, name: &str) {
        if name == "manifest.json" {
            self.versioned = true;
        } else if name == "complete" {
            self.complete = true;
        } else if let Some(index) = chunk_index(name) {
            self.chunks.insert(index);
        }
    }
}

fn list_books(remote: &impl Cloud, control: &SyncControl) -> Result<BTreeMap<String, BookObjects>> {
    let mut books = BTreeMap::<String, BookObjects>::new();
    control.check_cancelled()?;
    for key in remote.list(BOOKS)? {
        control.check_cancelled()?;
        let Some(path) = key.strip_prefix(BOOKS) else {
            continue;
        };
        let (hash, name) = path.split_once('/').unwrap_or((path, ""));
        if valid_digest(hash) {
            books.entry(hash.into()).or_default().record(name);
        }
    }
    let mut update = progress(SyncPhase::Auditing, books.len(), "Checking cloud originals");
    control.emit(update.clone());
    for (hash, objects) in &mut books {
        control.check_cancelled()?;
        // Flat listings already include the objects. Depth: 1 only gives
        // us the directory, so decide whether to descend for each hash.
        let has_children = objects.complete || objects.versioned || !objects.chunks.is_empty();
        if !has_children {
            objects.list_children(remote, &format!("{BOOKS}{hash}/"), control)?;
        }
        update.completed_items += 1;
        control.emit(update.clone());
    }
    Ok(books)
}

/// Cloud::list exposes names only. Charge the largest supported segment for
/// each layout, including a possibly shorter tail. Never GET every manifest.
pub fn audit_cloud_storage(
    remote: &impl Cloud,
    known_local_hashes: &HashSet<String>,
    control: &SyncControl,
) -> Result<CloudStorageAudit> {
    crate::with_active_control(control, || {
        Ok(inspect_storage(remote, known_local_hashes, control)?.0)
    })
}

fn inspect_storage(
    remote: &impl Cloud,
    known_local_hashes: &HashSet<String>,
    control: &SyncControl,
) -> Result<(CloudStorageAudit, BTreeMap<String, BookObjects>)> {
    let journal_segment_count = journal_count(remote, control)?;
    let books = list_books(remote, control)?;
    control.check_cancelled()?;
    let states = deletion_states(remote)?;
    control.check_cancelled()?;
    let mut audit = CloudStorageAudit {
        journal_segment_count,
        stale_pending_deletions: states
            .iter()
            .filter(|(hash, state)| {
                !state.uploading
                    && state.restoring.is_empty()
                    && !books.get(*hash).is_some_and(|b| b.complete)
            })
            .map(|(_, state)| state.pending.len())
            .sum(),
        ..CloudStorageAudit::default()
    };
    for (hash, objects) in &books {
        control.check_cancelled()?;
        let complete = objects.complete;
        let chunk_count = objects.chunks.len();
        if !complete && chunk_count == 0 {
            continue;
        }
        let state = states.get(hash);
        let has_deletion_marker = state.is_some_and(|d| !d.markers.is_empty());
        let has_pending_delete = state.is_some_and(|d| !d.pending.is_empty());
        let is_orphan = !complete
            && !state.is_some_and(BookDeletion::protects_chunks)
            && !known_local_hashes.contains(hash);
        let chunk = if objects.versioned {
            2 << 20
        } else {
            MAX_SEGMENT
        };
        let estimated_bytes = chunk_count as u64 * chunk as u64;
        audit.complete_book_count += usize::from(complete);
        audit.total_book_chunks += chunk_count;
        audit.estimated_book_bytes += estimated_bytes;
        if is_orphan {
            audit.orphan_book_count += 1;
            audit.orphan_chunk_count += chunk_count;
            audit.estimated_orphan_bytes += estimated_bytes;
        }
        audit.books.push(CloudBookEntry {
            hash: hash.clone(),
            complete,
            chunk_count,
            estimated_bytes,
            has_deletion_marker,
            has_pending_delete,
            is_orphan,
        });
    }
    audit.book_count = audit.books.len();
    Ok((audit, books))
}

/// Refine a selected book's logical size without fetching its whole payload.
/// This counts only listed chunks and does not attest their integrity.
pub fn cloud_original_bytes(remote: &impl Cloud, hash: &str, control: &SyncControl) -> Result<u64> {
    ensure!(valid_digest(hash), "invalid original digest");
    crate::with_active_control(control, || {
        control.check_cancelled()?;
        let prefix = format!("{BOOKS}{hash}/");
        let mut objects = BookObjects::default();
        objects.list_children(remote, &prefix, control)?;
        control.check_cancelled()?;
        let bytes = if objects.versioned {
            let layout = read_manifest(remote, hash, None)?;
            layout.listed_bytes(&objects.chunks)?
        } else if let Some(last) = objects.chunks.last() {
            let tail = remote.get(&format!("{prefix}{last}"))?;
            ensure!(tail.len() <= MAX_SEGMENT, "invalid original chunk size");
            (objects.chunks.len() - 1) as u64 * MAX_SEGMENT as u64 + tail.len() as u64
        } else {
            0
        };
        control.check_cancelled()?;
        Ok(bytes)
    })
}

impl Manifest {
    fn listed_bytes(&self, indices: &BTreeSet<usize>) -> Result<u64> {
        ensure!(
            indices
                .last()
                .is_none_or(|&i| i < self.size.div_ceil(self.chunk_size)),
            "invalid original chunk index"
        );
        Ok(indices
            .iter()
            .map(|&i| chunk_len(self.size, i, self.chunk_size) as u64)
            .sum())
    }
}

fn still_inactive(remote: &impl Cloud, hash: &str, control: &SyncControl) -> Result<bool> {
    control.check_cancelled()?;
    Ok(!deletion_states(remote)?
        .get(hash)
        .is_some_and(BookDeletion::protects_chunks))
}

pub struct PruneOptions {
    pub control: SyncControl,
    pub concurrency: usize,
}

impl From<&SyncControl> for PruneOptions {
    fn from(control: &SyncControl) -> Self {
        Self {
            control: control.clone(),
            concurrency: DEFAULT_CHUNK_CONCURRENCY,
        }
    }
}

/// Re-audit and fail closed on any ambiguous lookup. Never sweep a whole
/// prefix: even inside an orphan, only canonical numbered chunks are ours.
pub fn prune_cloud_orphans(
    remote: &(impl Cloud + Sync),
    known_local_hashes: &HashSet<String>,
    options: impl Into<PruneOptions>,
) -> Result<OrphanPruneReport> {
    let options = options.into();
    let control = &options.control;
    let width = worker_width(
        options.concurrency,
        crate::default_network_config().weak_network_mode,
    );
    crate::with_active_control(control, || {
        let (audit, snapshot) = inspect_storage(remote, known_local_hashes, control)?;
        let update = progress(
            SyncPhase::Pruning,
            audit.orphan_chunk_count,
            "Pruning incomplete originals",
        );
        control.emit(update.clone());
        let progress = Mutex::new(update);
        let advance = |amount| -> Result<()> {
            let mut update = progress
                .lock()
                .map_err(|_| anyhow::anyhow!("progress unavailable"))?;
            control.check_cancelled()?;
            update.completed_items += amount;
            control.emit(update.clone());
            control.check_cancelled()
        };
        let books: Vec<_> = audit
            .books
            .into_iter()
            .filter(|book| book.is_orphan)
            .collect();
        let prune = |book: &CloudBookEntry| -> Result<OrphanPruneReport> {
            let mut report = OrphanPruneReport::default();
            control.check_cancelled()?;
            let prefix = format!("{BOOKS}{}/", book.hash);
            let mut live = BookObjects::default();
            for key in remote.list(&prefix)? {
                control.check_cancelled()?;
                if let Some(name) = key.strip_prefix(&prefix) {
                    live.record(name);
                }
            }
            control.check_cancelled()?;
            // Only destructive candidates need a precise layout. Preserve
            // fail-closed behavior for malformed or disappearing manifests.
            let layout = if live.versioned && !live.complete {
                let m = read_manifest(remote, &book.hash, None)?;
                m.listed_bytes(&live.chunks)?;
                Some(m)
            } else {
                None
            };
            let guard = format!("{PREFIX}{}.pruning", book.hash);
            let guarded = remote.needs_prune_guard();
            // Announce before the final check. A new uploader must see this
            // intent or we must see its uploading marker (or complete).
            control.check_cancelled()?;
            remote.collection(PREFIX)?;
            control.check_cancelled()?;
            let (intent, expires) = reservation(&book.hash, "pruning", 15 * 60);
            remote.put_new(&intent, b"prune")?;
            if guarded {
                control.check_cancelled()?;
                remote.put_new(&guard, b"prune")?;
            }
            if live.complete
                || !still_inactive(remote, &book.hash, control)?
                || known_local_hashes.contains(&book.hash)
                || snapshot.get(&book.hash).is_none_or(|prior| {
                    prior.chunks != live.chunks || prior.versioned != live.versioned
                })
            {
                report.skipped_active += 1;
            } else {
                for index in live.chunks {
                    control.check_cancelled()?;
                    // A concurrent writer may reserve a delete or restore after our first DELETE.
                    // Query only this hash on stores with server-side prefix filters.
                    let interrupted = if guarded {
                        match remote.get(&guard) {
                            Ok(value) => value != b"prune",
                            Err(e) if e.is::<CloudObjectMissing>() => true,
                            Err(e) => return Err(e),
                        }
                    } else {
                        remote.has_new_barrier(&book.hash)?
                    };
                    if interrupted {
                        report.skipped_active += 1;
                        break;
                    }
                    control.check_cancelled()?;
                    match remote.get(&format!("{prefix}complete")) {
                        Ok(_) => {
                            report.skipped_active += 1;
                            break;
                        }
                        Err(e) if e.is::<CloudObjectMissing>() => {}
                        Err(e) => return Err(e),
                    }
                    control.check_cancelled()?;
                    if time::OffsetDateTime::now_utc().unix_timestamp() + 60 >= expires {
                        report.skipped_active += 1;
                        break;
                    }
                    remote.delete(&format!("{prefix}{index}"))?;
                    report.removed_chunks += 1;
                    report.freed_estimated_bytes += layout
                        .as_ref()
                        .map_or(MAX_SEGMENT, |m| chunk_len(m.size, index, m.chunk_size))
                        as u64;
                    advance(1)?;
                }
            }
            if guarded {
                remote.delete(&guard)?;
            }
            remote.delete(&intent)?;
            // Count skipped chunks toward progress, never toward reclaimed space.
            if report.removed_chunks < book.chunk_count {
                advance(book.chunk_count - report.removed_chunks)?;
            }
            Ok(report)
        };
        let results: Vec<_> = books.iter().map(|_| OnceLock::new()).collect();
        run_books(control, books.len(), width, |i| {
            let _ = results[i].set(prune(&books[i]));
            Ok(())
        })?;
        control.check_cancelled()?;
        let mut report = OrphanPruneReport::default();
        let mut errors = Vec::new();
        for (book, slot) in books.iter().zip(results) {
            match slot.into_inner().context("missing prune result")? {
                Ok(part) => {
                    report.removed_chunks += part.removed_chunks;
                    report.freed_estimated_bytes += part.freed_estimated_bytes;
                    report.skipped_active += part.skipped_active;
                }
                Err(e) if e.is::<SyncCancelled>() => return Err(e),
                Err(e) => errors.push((book.hash.as_str(), e)),
            }
        }
        if !errors.is_empty() {
            let summary = errors
                .iter()
                .map(|(hash, e)| format!("{hash}: {e}"))
                .collect::<Vec<_>>()
                .join(", ");
            return Err(errors.remove(0).1.context(summary));
        }
        Ok(report)
    })
}
