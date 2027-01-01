use super::*;
use ps_db::TextLocator;
use rusqlite::{Connection, ErrorCode, Transaction, TransactionBehavior};
use std::time::Duration;

fn locator(input: &V) -> Result<TextLocator> {
    Ok(TextLocator {
        chapter_index: usize::try_from(input["chapterIndex"].as_u64().context("index")?)?,
        chapter_key: input["chapterKey"].as_str().unwrap_or_default().to_owned(),
        paragraph_index: usize::try_from(input["paragraphIndex"].as_u64().unwrap_or_default())?,
        offset_utf16: usize::try_from(input["offsetUtf16"].as_u64().unwrap_or_default())?,
    })
}

struct RestoreTimeout<'a>(&'a Connection, Duration);

impl Drop for RestoreTimeout<'_> {
    fn drop(&mut self) {
        let _ = self.0.busy_timeout(self.1);
    }
}

fn begin_save(db: &Connection) -> rusqlite::Result<Transaction<'_>> {
    // Only BEGIN may retry. Restore the connection policy before running any
    // save statements, including when acquisition fails or unwinds.
    let prior = db.pragma_query_value(None, "busy_timeout", |row| row.get(0))?;
    let _restore = RestoreTimeout(db, Duration::from_millis(prior));
    db.busy_timeout(Duration::ZERO)?;
    let begin = || Transaction::new_unchecked(db, TransactionBehavior::Immediate);
    for ms in [15, 20, 25, 30, 35] {
        match begin() {
            Err(e)
                if matches!(
                    e.sqlite_error_code(),
                    Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                ) =>
            {
                std::thread::sleep(Duration::from_millis(ms));
            }
            result => return result,
        }
    }
    begin()
}

pub(super) fn save(p: &Partition, book: &str, input: &V) -> Result<()> {
    let point = locator(input)?;
    let percent = input["progressPercent"].as_f64();
    ensure!(percent.is_none_or(|v| (0.0..=100.0).contains(&v)));
    // Older clients can serialize an absent interval list as null. An explicit
    // empty array is authoritative and must not replay elapsedSeconds.
    let mut legacy;
    let input = if input.get("intervals").is_some_and(V::is_null) {
        legacy = input.clone();
        legacy
            .as_object_mut()
            .context("position")?
            .remove("intervals");
        &legacy
    } else {
        input
    };
    let mut left = if input.get("intervals").is_some() {
        0
    } else {
        input["elapsedSeconds"].as_u64().unwrap_or(0).min(86400)
    };
    let end = (time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64;
    let mut intervals = Vec::with_capacity(left.div_ceil(300) as usize);
    while left > 0 {
        let seconds = left.min(300);
        intervals.push((id(), end - left as i64 * 1000, seconds as u32));
        left -= seconds;
    }

    // Reserve the writer before save_locator takes its first snapshot.
    let tx = begin_save(&p.db)?;
    p.save_locator(book, &point, percent)?;
    if let Some(k) = input["completedChapterKey"].as_str() {
        p.complete_chapter(book, k)?;
    }
    if !ps_db::record_intervals(&tx, book, input, "pending")? {
        for (session, start, seconds) in intervals {
            p.record_session(&session, book, start, seconds)?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn bookmark_position(id: &str) -> Option<(usize, usize)> {
    let (paragraph, rest) = id.strip_prefix("rb:")?.split_once(':')?;
    let (offset, suffix) = rest.split_once(':')?;
    if suffix.is_empty() {
        return None;
    }
    Some((paragraph.parse().ok()?, offset.parse().ok()?))
}

fn bookmark_locator(input: &V) -> Result<TextLocator> {
    let coordinate = |value: &V| -> Result<usize> {
        let n = value
            .as_u64()
            .filter(|&n| n <= 9_007_199_254_740_991)
            .context("bookmark position")?;
        Ok(usize::try_from(n)?)
    };
    let offset = if input["startUtf16"].is_null() {
        &input["offsetUtf16"]
    } else {
        &input["startUtf16"]
    };
    Ok(TextLocator {
        chapter_index: coordinate(&input["chapterIndex"])?,
        chapter_key: text(input, "chapterKey")?.to_owned(),
        paragraph_index: input.get("paragraphIndex").map_or(Ok(0), coordinate)?,
        offset_utf16: if offset.is_null() {
            0
        } else {
            coordinate(offset)?
        },
    })
}

// A restored device bookmark may have a plain id and a separate locator.
// Prefer the locator when it still belongs to this chapter (e.g. after reflow).
fn stored_position(
    id: &str,
    raw: Option<&str>,
    chapter: usize,
    key: &str,
) -> Option<(usize, usize)> {
    raw.and_then(|s| serde_json::from_str::<V>(s).ok())
        .filter(|v| v["paragraphIndex"].is_u64())
        .and_then(|v| bookmark_locator(&v).ok())
        .filter(|point| point.chapter_index == chapter && point.chapter_key == key)
        .map(|point| (point.paragraph_index, point.offset_utf16))
        .or_else(|| bookmark_position(id))
}

pub(super) fn bookmarks(p: &Partition, book: &str) -> Result<Vec<V>> {
    let mut statement = p.db.prepare_cached(
        "SELECT b.id,b.chapter_index,b.chapter_key,b.chapter_title,b.excerpt,
       strftime('%Y-%m-%dT%H:%M:%fZ',b.created_at/1000.0,'unixepoch'),l.value_json
      FROM bookmarks b LEFT JOIN preferences l ON l.scope_key=?2 AND l.target_kind='book'
        AND l.target_id=b.book_id AND l.key='bookmark.locator:'||b.id
      WHERE b.book_id=?1 ORDER BY b.chapter_index,b.created_at,b.id",
    )?;
    let mut rows = statement.query(params![book, p.scope])?;
    let mut result = Vec::new();
    while let Some(r) = rows.next()? {
        let key = r.get_ref(0)?.as_str()?;
        let chapter = r.get::<_, usize>(1)?;
        let mut item = json!({"id":key,"bookId":book,"chapterIndex":chapter,"chapterKey":r.get_ref(2)?.as_str()?,"chapterTitle":ps_db::safe_chapter_title(r.get_ref(3)?.as_str()?,chapter),"excerpt":r.get_ref(4)?.as_str()?,"createdAt":r.get_ref(5)?.as_str()?});
        let position = stored_position(
            key,
            r.get::<_, Option<String>>(6)?.as_deref(),
            chapter,
            r.get_ref(2)?.as_str()?,
        );
        if let Some((paragraph, start)) = position {
            item["paragraphIndex"] = json!(paragraph);
            item["startUtf16"] = json!(start);
        }
        result.push(item);
    }
    Ok(result)
}

pub(super) fn toggle(p: &Partition, book: &str, input: &V) -> Result<bool> {
    let tx = p.db.unchecked_transaction()?;
    let key = text(input, "chapterKey")?;
    let index = input["chapterIndex"].as_u64().context("chapter index")?;
    if let Some(requested) = input.get("bookmarkId") {
        // A stale or malformed drawer selection must never become an add.
        if let Some(selected) = requested.as_str().filter(|id| !id.is_empty()) {
            tx.execute(
                "DELETE FROM bookmarks WHERE id=? AND book_id=? AND chapter_index=? AND chapter_key=?",
                params![selected, book, index, key],
            )?;
        }
        tx.commit()?;
        return Ok(false);
    }

    let positioned = input.get("paragraphIndex").is_some()
        || !input["startUtf16"].is_null()
        || !input["offsetUtf16"].is_null();
    let point = bookmark_locator(input)?;
    let mut nearest: Option<(usize, String)> = None;
    {
        let mut stmt = tx.prepare_cached(
            "SELECT b.id,l.value_json FROM bookmarks b LEFT JOIN preferences l
             ON l.scope_key=?4 AND l.target_kind='book' AND l.target_id=b.book_id
             AND l.key='bookmark.locator:'||b.id
             WHERE b.book_id=?1 AND b.chapter_index=?2 AND b.chapter_key=?3
             ORDER BY b.created_at DESC,b.id",
        )?;
        let mut rows = stmt.query(params![book, index, key, p.scope])?;
        while let Some(row) = rows.next()? {
            let old = row.get_ref(0)?.as_str()?;
            let position = stored_position(
                old,
                row.get::<_, Option<String>>(1)?.as_deref(),
                point.chapter_index,
                key,
            );
            if positioned {
                if let Some((paragraph, offset)) = position
                    && paragraph == point.paragraph_index
                {
                    let distance = offset.abs_diff(point.offset_utf16);
                    if distance <= 12 && nearest.as_ref().is_none_or(|(best, _)| distance < *best) {
                        nearest = Some((distance, old.to_owned()));
                    }
                }
            } else if position.is_none() {
                // Only chapter-only legacy callers toggle chapter-only rows.
                tx.execute(
                    "DELETE FROM bookmarks WHERE id=? AND book_id=?",
                    params![old, book],
                )?;
                drop(rows);
                drop(stmt);
                tx.commit()?;
                return Ok(false);
            }
        }
    }

    let mark = if let Some((_, mark)) = nearest {
        tx.execute(
            "UPDATE bookmarks SET chapter_title=?,excerpt=? WHERE id=? AND book_id=?",
            params![
                text(input, "chapterTitle")?,
                text(input, "excerpt")?,
                mark,
                book
            ],
        )?;
        mark
    } else {
        let mark = if positioned {
            format!(
                "rb:{}:{}:{}",
                point.paragraph_index,
                point.offset_utf16,
                id()
            )
        } else {
            id()
        };
        tx.execute(
            "INSERT INTO bookmarks(id,book_id,chapter_index,chapter_key,chapter_title,excerpt,created_at)
             VALUES(?,?,?,?,?,?,unixepoch()*1000)",
            params![mark, book, index, key, text(input, "chapterTitle")?, text(input, "excerpt")?],
        )?;
        mark
    };
    if positioned {
        tx.execute(
            "INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book',?,?,?)
             ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET
             value_json=excluded.value_json, revision=preferences.revision+1
             WHERE preferences.value_json<>excluded.value_json",
            params![
                book,
                format!("bookmark.locator:{mark}"),
                serde_json::to_string(&point)?
            ],
        )?;
    }
    tx.commit()?;
    Ok(true)
}

#[test]
fn bookmark_positions_accept_local_and_synced_ids() {
    assert_eq!(bookmark_position("rb:3:8:local"), Some((3, 8)));
    assert_eq!(bookmark_position("rb:12:4:g:ref"), Some((12, 4)));
    for legacy in ["old-id", "rb:2:5", "rb:2:bad:id", "rb:-1:0:id"] {
        assert_eq!(bookmark_position(legacy), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn book(dir: &Path) -> Result<Partition> {
        let p = Partition::open(dir, "device")?;
        crate::commands::prepare(&p)?;
        p.db.execute_batch(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('b','local','b','Book','TXT',0);
             INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid)
             VALUES('a','b',0,'chapter','a',1);",
        )?;
        p.db.busy_timeout(Duration::from_millis(73))?;
        Ok(p)
    }

    fn timeout(p: &Partition) -> rusqlite::Result<u64> {
        p.db.pragma_query_value(None, "busy_timeout", |r| r.get(0))
    }

    #[test]
    fn save_reserves_writer_before_reads_and_credits_once_after_fts_commit() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = book(dir.path())?;
        let worker = Partition::attach_worker(dir.path(), "device")?;
        let save_tx = begin_save(&p.db)?;
        assert_eq!(timeout(&p)?, 73);
        // A nested BEGIN fails immediately with a non-busy error.
        assert!(begin_save(&p.db).is_err());
        assert_eq!(timeout(&p)?, 73);
        assert_eq!(
            worker
                .db
                .execute_batch("BEGIN IMMEDIATE")
                .unwrap_err()
                .sqlite_error_code(),
            Some(ErrorCode::DatabaseBusy)
        );
        save_tx.rollback()?;

        let (ready, wait) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || -> Result<()> {
            let tx = Transaction::new_unchecked(&worker.db, TransactionBehavior::Immediate)?;
            ps_db::index_chapter(&tx, "b", 0, &["needle".into()])?;
            ready.send(())?;
            std::thread::sleep(Duration::from_millis(25));
            tx.commit()?;
            Ok(())
        });
        wait.recv_timeout(Duration::from_secs(5))?;
        save(
            &p,
            "b",
            &json!({"chapterIndex":0, "paragraphIndex":5, "elapsedSeconds":601, "completedChapterKey":"a"}),
        )?;
        writer.join().unwrap()?;
        save(&p, "b", &json!({"chapterIndex":0, "paragraphIndex":2}))?;
        assert_eq!(timeout(&p)?, 73);
        assert_eq!(p.search(None, "needle")?.len(), 1);
        assert!(p.db.query_row(
            "SELECT count(*)=3 AND sum(credited_seconds)=601 AND max(ended_at)-min(started_at)=601000
             AND max(credited_seconds)=300 AND (SELECT count(*) FROM chapter_completions)=1
             AND (SELECT json_extract(furthest_locator,'$.paragraphIndex') FROM reading_progress)=5
             FROM reading_sessions",
            [], |r| r.get::<_, bool>(0),
        )?);
        Ok(())
    }

    #[test]
    fn exhausted_begin_and_failed_last_interval_leave_no_partial_save() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let p = book(dir.path())?;
        let other = Partition::attach_worker(dir.path(), "device")?;
        let blocker = Transaction::new_unchecked(&other.db, TransactionBehavior::Immediate)?;
        let input = json!({"chapterIndex":0, "elapsedSeconds":301, "completedChapterKey":"a"});
        let error = save(&p, "b", &input).unwrap_err();
        assert_eq!(
            error
                .downcast_ref::<rusqlite::Error>()
                .unwrap()
                .sqlite_error_code(),
            Some(ErrorCode::DatabaseBusy)
        );
        assert_eq!(timeout(&p)?, 73);
        blocker.rollback()?;
        p.db.execute_batch(
            "CREATE TEMP TRIGGER reject_last BEFORE INSERT ON reading_sessions
             WHEN NEW.credited_seconds=1 BEGIN SELECT RAISE(ABORT,'reject interval'); END;",
        )?;
        assert!(save(&p, "b", &input).is_err());
        assert_eq!(timeout(&p)?, 73);
        assert!(p.db.is_autocommit());
        assert!(p.db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM reading_progress)
             AND NOT EXISTS(SELECT 1 FROM chapter_completions)
             AND NOT EXISTS(SELECT 1 FROM reading_sessions)
             AND last_opened_at IS NULL FROM local_books",
            [],
            |r| r.get::<_, bool>(0),
        )?);
        save(&p, "b", &json!({"chapterIndex":0, "elapsedSeconds":100000}))?;
        assert!(p.db.query_row(
            "SELECT count(*)=288 AND sum(credited_seconds)=86400 FROM reading_sessions",
            [],
            |r| r.get::<_, bool>(0),
        )?);
        Ok(())
    }
}
