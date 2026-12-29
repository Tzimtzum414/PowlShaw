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
    PeerPending,
    Deleted(Vec<String>),
    Restoring(Vec<String>),
}

impl Deletion {
    pub(super) fn pending(&self) -> bool {
        matches!(self, Self::Pending { .. } | Self::PeerPending)
    }
}

type Records = BTreeMap<String, Deletion>;

fn key(destination: &str, hash: &str) -> String {
    format!("byos_delete:{destination}:{hash}")
}

pub(super) fn load(p: &ps_db::Partition, destination: &str) -> Result<Records> {
    let prefix = key(destination, "");
    let mut stmt =
        p.db.prepare("SELECT key,value FROM client_settings WHERE key GLOB ?")?;
    let mut rows = stmt.query([format!("{prefix}*")])?;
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
        "DELETE FROM client_settings WHERE key=?",
        [key(destination, hash)],
    )?;
    Ok(())
}

fn confirm(p: &ps_db::Partition, destination: &str, hash: &str, deleted: &Deletion) -> Result<()> {
    let tx = p.db.unchecked_transaction()?;
    set(p, &key(destination, hash), &json!(deleted))?;
    tx.execute(
        "DELETE FROM client_settings WHERE key GLOB ?",
        [format!("uploaded:{destination}:*:{hash}")],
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

pub(super) fn reconcile(
    p: &ps_db::Partition,
    remote: &(impl Cloud + Sync),
    destination: &str,
) -> Result<Records> {
    let cancelled = || crate::sync::management::active_control().is_some_and(|c| c.is_cancelled());
    for (_, record) in load(p, destination)? {
        if cancelled() {
            return load(p, destination);
        }
        if let Deletion::Pending {
            identity,
            token,
            published,
        } = record
        {
            match finish(p, remote, destination, &identity, &token, published) {
                Ok(()) => {}
                Err(error) if error.is::<ps_sync_byos::SyncCancelled>() => return Err(error),
                Err(_) => {}
            }
        }
    }
    let mut local = load(p, destination)?;
    if cancelled() {
        return Ok(local);
    }
    let cloud = book_deletions(remote)?;
    // A missing tombstone alone could also mean the folder was wiped.
    // Require a completed re-upload before releasing a local exclusion.
    if local.keys().any(|hash| !cloud.contains_key(hash)) {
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
