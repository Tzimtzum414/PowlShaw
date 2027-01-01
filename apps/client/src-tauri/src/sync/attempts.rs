//! Local-only attempt ledger. Open a row before loading credentials or the journal.
//! Recovery belongs to partition startup, before dispatching any workers.
use anyhow::{Result, ensure};
use ps_db::Partition;
use rusqlite::{Connection, params};
use serde_json::{Value, json};

pub const LIMIT: usize = 30;

pub fn ensure_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS byos_sync_attempts (
            attempt_id TEXT PRIMARY KEY,
            destination_id TEXT NOT NULL,
            provider TEXT NOT NULL,
            trigger_kind TEXT NOT NULL,
            started_at INTEGER NOT NULL,
            finished_at INTEGER,
            outcome TEXT NOT NULL,
            phase TEXT,
            error_code TEXT,
            http_status INTEGER,
            retryable INTEGER NOT NULL DEFAULT 0 CHECK (retryable IN (0,1)),
            upload_count INTEGER NOT NULL DEFAULT 0,
            download_count INTEGER NOT NULL DEFAULT 0,
            omitted_count INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE INDEX IF NOT EXISTS byos_sync_attempts_destination_started
        ON byos_sync_attempts(destination_id, started_at DESC);",
    )?;
    // Existing rows have only the former destination key. Claim them only
    // after the caller verifies that exact account + root identity.
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('byos_sync_attempts') WHERE name='account_id')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        db.execute_batch("ALTER TABLE byos_sync_attempts ADD COLUMN account_id TEXT")?;
    }
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('byos_sync_attempts') WHERE name='retry_after_seconds')",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        db.execute_batch("ALTER TABLE byos_sync_attempts ADD COLUMN retry_after_seconds INTEGER")?;
    }
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS byos_sync_attempts_account_started
         ON byos_sync_attempts(coalesce(account_id,destination_id),started_at DESC)",
    )?;
    Ok(())
}

pub fn next_attempt_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn record_start(
    p: &Partition,
    destination_id: &str,
    provider: &str,
    trigger_kind: &str,
) -> Result<String> {
    ensure!(!destination_id.is_empty(), "missing sync destination");
    ensure!(
        valid_tag(provider) && valid_tag(trigger_kind),
        "invalid attempt metadata"
    );
    ensure_schema(&p.db)?;
    let id = next_attempt_id();
    p.db.execute(
        "INSERT INTO byos_sync_attempts
         (attempt_id,destination_id,provider,trigger_kind,started_at,outcome,phase)
         VALUES (?1,?2,?3,?4,CAST(unixepoch('subsec')*1000 AS INTEGER),'running','preparing')",
        params![id, destination_id, provider, trigger_kind],
    )?;
    Ok(id)
}

pub(super) fn bind_account(p: &Partition, id: &str, account: &str) -> Result<()> {
    ensure!(
        !account.is_empty() && account.len() <= 256,
        "invalid account scope"
    );
    let changed = p.db.execute(
        "UPDATE byos_sync_attempts SET account_id=?2,destination_id=?2
         WHERE attempt_id=?1 AND outcome='running' AND finished_at IS NULL
           AND coalesce(account_id,destination_id) IN (?2,'unconfigured')",
        params![id, account],
    )?;
    ensure!(changed == 1, ps_sync_byos::SyncCancelled);
    Ok(())
}

pub(super) fn bind_provider(p: &Partition, id: &str, provider: &str) -> Result<()> {
    ensure!(valid_tag(provider), "invalid attempt metadata");
    p.db.execute(
        "UPDATE byos_sync_attempts SET provider=?2
         WHERE attempt_id=?1 AND outcome='running' AND finished_at IS NULL",
        params![id, provider],
    )?;
    Ok(())
}

/// The destination is a stable opaque key derived from BOTH account and root.
/// Keep the early row under the account even if root discovery never succeeds.
pub(super) fn bind_root(p: &Partition, id: &str, account: &str, destination: &str) -> Result<()> {
    let changed = p.db.execute(
        "UPDATE byos_sync_attempts SET account_id=?2,destination_id=?3
         WHERE attempt_id=?1 AND outcome='running' AND finished_at IS NULL
         AND ((account_id IS NULL AND destination_id=?2)
           OR (account_id=?2 AND destination_id IN (?2,?3))
           OR (account_id='unconfigured' AND destination_id='unconfigured'))",
        params![id, account, destination],
    )?;
    ensure!(changed == 1, "invalid attempt binding");
    p.db.execute(
        "UPDATE byos_sync_attempts SET account_id=?1
         WHERE account_id IS NULL AND destination_id=?2 AND outcome<>'running'",
        params![account, destination],
    )?;
    Ok(())
}

// The ledger is not a log of arbitrary strings or provider responses.
fn valid_tag(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

#[derive(Clone, Copy, Debug)]
pub struct AttemptUpdate<'a> {
    pub outcome: &'a str,
    pub phase: &'a str,
    pub error_code: Option<&'a str>,
    pub http_status: Option<u16>,
    pub retryable: bool,
    pub retry_after_seconds: Option<u32>,
    pub upload_count: usize,
    pub download_count: usize,
    pub omitted_count: usize,
}

impl<'a> AttemptUpdate<'a> {
    pub fn success() -> Self {
        Self {
            outcome: "success",
            phase: "completed",
            error_code: None,
            http_status: None,
            retryable: false,
            retry_after_seconds: None,
            upload_count: 0,
            download_count: 0,
            omitted_count: 0,
        }
    }

    pub fn failure(failure: &'a Value) -> Self {
        Self {
            outcome: if failure["code"] == "cancelled" {
                "cancelled"
            } else {
                "error"
            },
            phase: failure["phase"].as_str().unwrap_or("unknown"),
            error_code: failure["code"].as_str(),
            http_status: failure["httpStatus"]
                .as_u64()
                .and_then(|n| u16::try_from(n).ok()),
            retryable: failure["retryable"] == true,
            retry_after_seconds: failure["retryAfterSeconds"]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .filter(|n| *n <= 86400),
            ..Self::success()
        }
    }
}

pub fn finalize_attempt(p: &Partition, attempt_id: &str, update: AttemptUpdate<'_>) -> Result<()> {
    ensure!(
        matches!(
            update.outcome,
            "success" | "partial" | "cancelled" | "error" | "failed" | "interrupted"
        ) && update.http_status.is_none_or(|n| (100..=599).contains(&n))
            && update.retry_after_seconds.is_none_or(|n| n <= 86400),
        "invalid attempt result"
    );
    // One conditional write also resolves a race against crash recovery.
    p.db.execute(
        "UPDATE byos_sync_attempts SET
            finished_at=max(started_at,CAST(unixepoch('subsec')*1000 AS INTEGER)),
            outcome=?2,phase=?3,error_code=?4,http_status=?5,retryable=?6,
            upload_count=?7,download_count=?8,omitted_count=?9,retry_after_seconds=?10
         WHERE attempt_id=?1 AND outcome='running' AND finished_at IS NULL",
        params![
            attempt_id,
            update.outcome,
            super::management::attempt_phase(update.phase),
            update.error_code.map(super::management::attempt_code),
            update.http_status,
            update.retryable,
            update.upload_count,
            update.download_count,
            update.omitted_count,
            update.retry_after_seconds
        ],
    )?;
    Ok(())
}

/// Use at the transfer boundary. A failed history write must never replace
/// the original error (in particular its cancellation or app-lock type).
pub fn finalize_result<T>(
    p: &Partition,
    attempt_id: &str,
    update: AttemptUpdate<'_>,
    transfer: Result<T>,
) -> Result<T> {
    let recorded = finalize_attempt(p, attempt_id, update);
    let value = transfer?;
    recorded?;
    Ok(value)
}

/// Call once on startup, when all remaining running rows belong to a prior process.
/// Elapsed time alone cannot distinguish a slow book transfer from a crash.
pub fn recover_interrupted_attempts(p: &Partition) -> Result<usize> {
    ensure_schema(&p.db)?;
    Ok(p.db.execute(
        "UPDATE byos_sync_attempts SET outcome='interrupted',error_code='interrupted',
            retryable=1,finished_at=max(started_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
         WHERE outcome='running' AND finished_at IS NULL",
        [],
    )?)
}

pub fn list_attempts(
    p: &Partition,
    destination_id: Option<&str>,
    limit: usize,
) -> Result<Vec<Value>> {
    query_attempts(p, destination_id, limit, false, None)
}

pub(super) fn latest_failure(p: &Partition, destination_id: &str) -> Result<Option<Value>> {
    Ok(query_attempts(p, Some(destination_id), 1, true, None)?.pop())
}

pub(super) fn receipt(p: &Partition, account: &str, id: &str) -> Result<Value> {
    query_attempts(p, Some(account), 1, false, Some(id))?
        .pop()
        .ok_or_else(|| anyhow::anyhow!("missing attempt receipt"))
}

pub(super) fn retry_at(p: &Partition, account: &str) -> Result<i64> {
    ensure_schema(&p.db)?;
    Ok(p.db.query_row(
        "SELECT coalesce(max(finished_at+1000*retry_after_seconds),0)
        FROM byos_sync_attempts WHERE coalesce(account_id,destination_id)=? AND retry_after_seconds BETWEEN 1 AND 86400",
        [account], |row| row.get(0))?)
}

fn query_attempts(
    p: &Partition,
    destination_id: Option<&str>,
    limit: usize,
    failures_only: bool,
    attempt_id: Option<&str>,
) -> Result<Vec<Value>> {
    ensure_schema(&p.db)?;
    // Keep the destination predicate indexable. rowid breaks ties within a millisecond.
    let scope = if destination_id.is_some() {
        "coalesce(account_id,destination_id)=?1"
    } else {
        "?1 IS NULL"
    };
    let mut stmt = p.db.prepare(&format!(
        "SELECT attempt_id,destination_id,provider,trigger_kind,started_at,finished_at,
                outcome,phase,error_code,http_status,retryable,upload_count,download_count,omitted_count,
                retry_after_seconds
         FROM byos_sync_attempts WHERE {scope} AND (?4 IS NULL OR attempt_id=?4)
           AND (NOT ?2 OR outcome IN ('error','failed','interrupted')
                OR (outcome='partial' AND error_code IS NOT NULL))
         ORDER BY started_at DESC,rowid DESC LIMIT ?3"
    ))?;
    let rows = stmt.query_map(
        params![destination_id, failures_only, limit.min(LIMIT),attempt_id],
        |row| {
            Ok(json!({
                "attemptId": row.get::<_, String>(0)?,
                "destinationId": row.get::<_, String>(1)?,
                "provider": row.get::<_, String>(2)?,
                "triggerKind": row.get::<_, String>(3)?,
                "startedAt": row.get::<_, i64>(4)?,
                "finishedAt": row.get::<_, Option<i64>>(5)?,
                "outcome": row.get::<_, String>(6)?,
                "phase": row.get::<_, Option<String>>(7)?.as_deref().map(super::management::attempt_phase),
                "errorCode": row.get::<_, Option<String>>(8)?.as_deref().map(super::management::attempt_code),
                "httpStatus": row.get::<_, Option<u16>>(9)?,
                "retryable": row.get::<_, bool>(10)?,
                "uploadCount": row.get::<_, usize>(11)?,
                "downloadCount": row.get::<_, usize>(12)?,
                "omittedCount": row.get::<_, usize>(13)?,
                "retryAfterSeconds": row.get::<_, Option<u32>>(14)?,
            }))
        },
    )?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn partition() -> Result<Partition> {
        Ok(Partition {
            db: Connection::open_in_memory()?,
            dir: Default::default(),
            scope: "device".into(),
        })
    }

    #[test]
    fn queued_delete_cannot_follow_a_changed_account() -> Result<()> {
        let p = partition()?;
        let id = record_start(&p, "first", "unknown", "delete")?;
        assert!(
            bind_account(&p, &id, "second")
                .unwrap_err()
                .is::<ps_sync_byos::SyncCancelled>()
        );
        assert!(list_attempts(&p, Some("second"), 1)?.is_empty());
        bind_account(&p, &id, "first")?;
        bind_root(&p, &id, "first", "root")?;
        assert_eq!(receipt(&p, "first", &id)?["destinationId"], "root");
        Ok(())
    }

    #[test]
    fn running_then_first_terminal_result_wins() -> Result<()> {
        let p = partition()?;
        ensure_schema(&p.db)?;
        ensure_schema(&p.db)?;
        let id = record_start(&p, "a", "gdrive", "manual")?;
        let row = &list_attempts(&p, Some("a"), 1)?[0];
        assert_eq!(row["outcome"], "running");
        assert!(row["finishedAt"].is_null());
        assert_eq!(row["retryable"], false);

        let failure =
            json!({"code":"rate_limited","phase":"journal","httpStatus":429,"retryable":true});
        let update = AttemptUpdate {
            upload_count: 2,
            download_count: 3,
            omitted_count: 4,
            ..AttemptUpdate::failure(&failure)
        };
        finalize_attempt(&p, &id, update)?;
        let terminal = list_attempts(&p, Some("a"), 1)?;
        let row = &terminal[0];
        assert_eq!(row["attemptId"], id);
        assert_eq!(row["outcome"], "error");
        assert_eq!(row["errorCode"], "rate_limited");
        assert_eq!(row["phase"], "journal");
        assert_eq!(row["httpStatus"], 429);
        assert_eq!(row["retryable"], true);
        assert_eq!(row["uploadCount"], 2);
        assert_eq!(row["downloadCount"], 3);
        assert_eq!(row["omittedCount"], 4);
        assert!(row["finishedAt"].as_i64().unwrap() >= row["startedAt"].as_i64().unwrap());
        finalize_attempt(&p, &id, AttemptUpdate::success())?;
        assert_eq!(list_attempts(&p, None, 10)?, terminal);
        assert_eq!(recover_interrupted_attempts(&p)?, 0);
        Ok(())
    }

    #[test]
    fn startup_recovery_is_idempotent_and_survives_reopening() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().join("partition");
        let p = Partition::open(&dir, "device")?;
        let complete = record_start(&p, "a", "webdav", "manual")?;
        finalize_attempt(&p, &complete, AttemptUpdate::success())?;
        let interrupted = record_start(&p, "b", "s3", "auto")?;
        drop(p);
        let p = Partition::open(&dir, "device")?;
        assert_eq!(recover_interrupted_attempts(&p)?, 1);
        assert_eq!(recover_interrupted_attempts(&p)?, 0);
        finalize_attempt(&p, &interrupted, AttemptUpdate::success())?;
        let row = latest_failure(&p, "b")?.unwrap();
        assert_eq!(row["outcome"], "interrupted");
        assert_eq!(row["retryable"], true);
        assert!(row["finishedAt"].is_number());
        assert!(latest_failure(&p, "a")?.is_none());
        assert_eq!(list_attempts(&p, Some("a"), 1)?[0]["outcome"], "success");
        Ok(())
    }

    #[test]
    fn stable_tie_order_and_limit_are_applied_after_destination_filter() -> Result<()> {
        let p = partition()?;
        let mut ids = Vec::new();
        for _ in 0..31 {
            ids.push(record_start(&p, "a", "onedrive", "manual")?);
        }
        let other = record_start(&p, "b", "webdav", "launch")?;
        p.db.execute("UPDATE byos_sync_attempts SET started_at=1", [])?;
        let rows = list_attempts(&p, Some("a"), usize::MAX)?;
        assert_eq!(rows.len(), 30);
        assert_eq!(rows[0]["attemptId"], ids[30]);
        assert_eq!(rows[29]["attemptId"], ids[1]);
        assert_eq!(list_attempts(&p, None, 1)?[0]["attemptId"], other);
        assert!(list_attempts(&p, Some("b"), 0)?.is_empty());
        Ok(())
    }

    #[test]
    fn secondary_history_failure_preserves_original_transfer_type() -> Result<()> {
        let p = partition()?;
        let id = record_start(&p, "a", "s3", "manual")?;
        p.db.execute_batch("PRAGMA query_only=ON")?;
        let result = finalize_result::<()>(
            &p,
            &id,
            AttemptUpdate {
                outcome: "cancelled",
                phase: "upload",
                ..AttemptUpdate::success()
            },
            Err(ps_sync_byos::SyncCancelled.into()),
        );
        assert!(result.unwrap_err().is::<ps_sync_byos::SyncCancelled>());
        assert!(finalize_result(&p, &id, AttemptUpdate::success(), Ok(())).is_err());
        Ok(())
    }

    #[test]
    fn partial_terminal_filters_unrecognized_metadata_and_survives_retry() -> Result<()> {
        let p = partition()?;
        let id = record_start(&p, "a", "gdrive", "manual")?;
        finalize_attempt(
            &p,
            &id,
            AttemptUpdate {
                outcome: "partial",
                phase: "synthetic_detail",
                error_code: Some("synthetic_detail"),
                omitted_count: 1,
                ..AttemptUpdate::success()
            },
        )?;
        finalize_attempt(&p, &id, AttemptUpdate::success())?;
        let row = latest_failure(&p, "a")?.unwrap();
        assert_eq!(row["outcome"], "partial");
        assert_eq!(row["phase"], "unknown");
        assert_eq!(row["errorCode"], "unknown");
        assert_eq!(row["omittedCount"], 1);
        assert_eq!(recover_interrupted_attempts(&p)?, 0);
        Ok(())
    }
}
