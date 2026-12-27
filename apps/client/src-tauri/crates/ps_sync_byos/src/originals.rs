//! A separate, flat collection keeps tombstones visible to WebDAV Depth: 1
//! listings and outside the prefix swept during chunk cleanup.
use crate::{Cloud, MAX_SEGMENT};
use anyhow::{Result, ensure};
use std::collections::BTreeMap;

const PREFIX: &str = "vault/book-deletions/";

#[derive(Default)]
pub struct BookDeletion {
    pub pending: Vec<String>,
    pub markers: Vec<String>,
    restoring: Vec<String>,
}

fn valid_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn book_deletions(remote: &impl Cloud) -> Result<BTreeMap<String, BookDeletion>> {
    remote.collection(PREFIX)?;
    list_deletions(remote)
}

fn list_deletions(remote: &impl Cloud) -> Result<BTreeMap<String, BookDeletion>> {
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
            "restoring" => result
                .entry(hash.into())
                .or_default()
                .restoring
                .push(token.into()),
            _ => {}
        }
    }
    result.retain(|_, entry| !entry.markers.is_empty() || !entry.pending.is_empty());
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

pub fn reserve_delete(remote: &impl Cloud, hash: &str, token: &str) -> Result<()> {
    ensure!(valid_hex(hash, 64) && valid_hex(token, 32));
    remote.collection(PREFIX)?;
    remote.put_new(&format!("{PREFIX}{hash}.{token}.pending"), b"pending")
}

pub fn finish_delete(
    remote: &impl Cloud,
    hash: &str,
    size: usize,
    token: &str,
) -> Result<Vec<String>> {
    ensure!(valid_hex(hash, 64) && valid_hex(token, 32));
    let marker = format!("{PREFIX}{hash}.{token}");
    let pending = format!("{marker}.pending");
    // Take over only intents observed BEFORE the sweep. A deletion started
    // later owns its own barrier. Leave ours until all peer cleanup succeeds.
    let mut observed = list_deletions(remote)?.remove(hash).unwrap_or_default();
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
    sweep(remote, hash, size)?;
    remote.put_new(&marker, b"deleted")?;
    for prior in &observed.restoring {
        remote.delete(&format!("{PREFIX}{hash}.{prior}.restoring"))?;
    }
    for peer in observed.pending.iter().filter(|t| *t != token) {
        remote.delete(&format!("{PREFIX}{hash}.{peer}.pending"))?;
    }
    remote.delete(&pending)?;
    observed.markers.push(token.into());
    observed.markers.sort();
    observed.markers.dedup();
    Ok(observed.markers)
}

impl BookDeletion {
    fn blocks(&self, acknowledged: &[String]) -> bool {
        !self.pending.is_empty() || self.markers.iter().any(|t| !acknowledged.contains(t))
    }
}

/// A restore announces its acknowledged generation before writing any shared
/// chunks. A stale uploader must never sweep a peer's authorized restoration.
pub fn begin_restore(remote: &impl Cloud, hash: &str, tokens: &[String]) -> Result<()> {
    ensure!(valid_hex(hash, 64));
    for token in tokens {
        ensure!(valid_hex(token, 32));
        remote.put_new(&format!("{PREFIX}{hash}.{token}.restoring"), b"restoring")?;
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
