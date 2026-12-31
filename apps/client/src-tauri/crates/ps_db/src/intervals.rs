use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::Value;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadingInterval {
    pub session_id: String,
    pub segment_index: u32,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub credited_seconds: u32,
    pub local_day: String,
    pub utc_offset_min: i32,
    pub timezone_id: Option<String>,
    #[serde(default)]
    pub read_chars: u32,
}
/// Midnight and upload continuations use the negative half of the segment space, so
/// the next client segment and its retries can never collide with it.
pub fn record_intervals(db: &Connection, book: &str, input: &Value, state: &str) -> Result<bool> {
    let Some(raw) = input.get("intervals") else {
        return Ok(false);
    };
    let intervals: Vec<ReadingInterval> = serde_json::from_value(raw.clone())?;
    ensure!(intervals.len() <= 4096);
    let tx = db
        .is_autocommit()
        .then(|| db.unchecked_transaction())
        .transpose()?;
    for i in intervals {
        let start = i.started_at_ms;
        let end = i.ended_at_ms;
        ensure!((0..=253402127999999).contains(&start) && end > start && end - start <= 86400000);
        let duration = end - start;
        ensure!(
            !i.session_id.is_empty()
                && i.session_id.len() <= 256
                && (-840..=840).contains(&i.utc_offset_min)
                && i.timezone_id.as_ref().is_none_or(|s| s.len() <= 128)
        );
        ensure!(i64::from(i.credited_seconds) <= (duration + 999) / 1000);
        let offset = i64::from(i.utc_offset_min) * 60000;
        let midnight = ((start + offset).div_euclid(86400000) + 1) * 86400000 - offset;
        let mut t = start;
        let mut part = 0i64;
        while t < end {
            let mut stop = if t < midnight { end.min(midnight) } else { end };
            // The co-reading outbox accepts at most five minutes per stored row.
            if state.starts_with("reading:") {
                stop = stop.min(t + 300_000);
            }
            let date: String =
                db.query_row("SELECT date(?/1000.0,'unixepoch')", [t + offset], |r| {
                    r.get(0)
                })?;
            ensure!(t != start || i.local_day == date, "invalid local day");
            let index = if t == start {
                i64::from(i.segment_index)
            } else {
                -1 - i64::from(i.segment_index) - (part - 1) * (1i64 << 32)
            };
            let split = |total: u32| {
                i64::from(total) * (stop - start) / duration
                    - i64::from(total) * (t - start) / duration
            };
            let seconds = split(i.credited_seconds);
            let id = format!("interval:{}:{}:{}", i.session_id.len(), i.session_id, index);
            db.prepare_cached(
                "INSERT OR IGNORE INTO reading_sessions(
                    id,book_id,started_at,ended_at,active_spans_json,credited_seconds,sync_state,
                    session_id,segment_index,local_day,utc_offset_min,timezone_id,read_chars)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            )?
            .execute(params![
                id,
                book,
                t,
                stop,
                format!("[[{t},{stop}]]"),
                seconds,
                if seconds == 0 { "local" } else { state },
                i.session_id,
                index,
                date,
                i.utc_offset_min,
                i.timezone_id,
                split(i.read_chars)
            ])?;
            t = stop;
            part += 1;
        }
    }
    if let Some(tx) = tx {
        tx.commit()?;
    }
    Ok(true)
}
