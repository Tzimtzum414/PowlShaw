use super::{Client, text};
use anyhow::{Context, Result, ensure};
use ps_db::Partition;
use rusqlite::{OptionalExtension, params};
use serde_json::{Value as V, json};
use std::collections::HashSet;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

fn custom_font(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_typography(patch: &V) -> Result<()> {
    for (field, value) in patch.as_object().context("book typography")? {
        let valid = match field.as_str() {
            "fontFamily" => value.as_str().is_some_and(|key| {
                matches!(
                    key,
                    "default"
                        | "genryumin"
                        | "fangsong"
                        | "wenkai"
                        | "sans"
                        | "rounded"
                        | "system_sans"
                        | "system_serif"
                ) || custom_font(key)
            }),
            "fontSizePx" => matches!(value.as_u64(), Some(13..=28)),
            "lineHeight" => value.as_f64().is_some_and(|v| (1.0..=3.0).contains(&v)),
            "marginLevel" => matches!(value.as_str(), Some("compact" | "standard" | "wide")),
            "layoutMode" => matches!(value.as_str(), Some("horizontal" | "vertical-rl")),
            "pageTurnAnimation" => {
                matches!(value.as_str(), Some("cover" | "slide" | "none" | "scroll"))
            }
            "spreadColumns" => matches!(value.as_u64(), Some(1 | 2)),
            "usePublisherStyles" | "enabled" => value.is_boolean(),
            _ => false,
        };
        ensure!(valid, "invalid book typography");
    }
    Ok(())
}

pub(super) fn typography_v2(p: &Partition, kind: &str, id: &str, patch: Option<&V>) -> Result<V> {
    let raw = p.db.query_row(
        "SELECT value_json FROM preferences WHERE target_kind=? AND target_id=? AND key='typography.v2'",
        params![kind,id], |r|r.get::<_,String>(0)
    ).optional()?;
    let stored: V = raw
        .map(|raw| serde_json::from_str(&raw))
        .transpose()?
        .unwrap_or_default();
    let Some(patch) = patch else {
        return Ok(stored);
    };
    ensure!(
        stored.is_null() || ps_sync_byos::valid_typography_v2(&stored),
        "unsupported typography version"
    );
    ensure!(
        ps_sync_byos::valid_typography_v2(patch),
        "invalid typography v2"
    );
    let data: String = p.db.query_row(
        "INSERT INTO preferences(target_kind,target_id,key,value_json)
         VALUES(?,?,'typography.v2',?)
         ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET
         value_json=CASE WHEN excluded.target_kind='global' THEN excluded.value_json
                         ELSE json_patch(preferences.value_json,excluded.value_json) END,
         revision=preferences.revision+1 RETURNING value_json",
        params![kind, id, patch.to_string()],
        |r| r.get(0),
    )?;
    Ok(serde_json::from_str(&data)?)
}

// Only known leaves can be reset. Never interpolate incoming keys into SQL.
fn reset_field(p: &Partition, book: &str, key: &str) -> Result<()> {
    let (section, legacy) = match key {
        "family" => ("font", Some("fontFamily")),
        "publisherMode" => ("font", Some("usePublisherStyles")),
        "size" => ("font", Some("fontSizePx")),
        "weight" => ("font", None),
        "lineHeight" => ("paragraph", Some("lineHeight")),
        "paragraphBefore" | "paragraphAfter" | "letterSpacing" | "wordSpacing"
        | "firstLineIndent" | "textAlign" => ("paragraph", None),
        "columns" => ("layout", Some("spreadColumns")),
        "writingDirection" => ("layout", Some("layoutMode")),
        "maxLineWidth" | "columnGap" => ("layout", None),
        "left" | "right" | "top" | "bottom" => ("layout.margins", None),
        "turnMode" => ("navigation", Some("pageTurnAnimation")),
        "motionSpeed" => ("navigation", None),
        _ => anyhow::bail!("unknown typography field"),
    };
    let stored = typography_v2(p, "book", book, None)?;
    ensure!(
        stored.is_null() || ps_sync_byos::valid_typography_v2(&stored),
        "unsupported typography version"
    );
    let remove = |version: &str, path: String| {
        p.db.execute(
            "UPDATE preferences SET value_json=json_remove(value_json,?), revision=revision+1
  WHERE target_kind='book' AND target_id=? AND key=?",
            params![path, book, version],
        )
    };
    if matches!(key, "left" | "right") {
        let old = legacy_typography(p, book, None)?;
        let other = if key == "left" { "right" } else { "left" };
        if let Some(level) = old["marginLevel"].as_str() {
            if stored["layout"]["margins"][other].is_null() {
                let width = match level {
                    "compact" => 18,
                    "wide" => 40,
                    _ => 26,
                };
                typography_v2(
                    p,
                    "book",
                    book,
                    Some(&json!({"version":2,"layout":{"margins":{(other):width}}})),
                )?;
            }
            remove("typography.v1", "$.marginLevel".into())?;
        }
    }
    remove("typography.v2", format!("$.{section}.{key}"))?;
    if let Some(field) = legacy {
        remove("typography.v1", format!("$.{field}"))?;
    }
    Ok(())
}

fn typography(p: &Partition, book: &str, patch: Option<&V>) -> Result<V> {
    let mut legacy = patch.cloned();
    if let Some(fields) = legacy
        .as_mut()
        .and_then(V::as_object_mut)
        .and_then(|o| o.remove("resetFields"))
    {
        let keys = fields.as_array().context("typography fields")?;
        // A full reset includes all 14 numeric and 7 categorical fields.
        ensure!(keys.len() <= 21, "invalid group");
        for key in keys {
            reset_field(p, book, key.as_str().context("typography field")?)?;
        }
    }
    if let Some(field) = legacy
        .as_mut()
        .and_then(V::as_object_mut)
        .and_then(|o| o.remove("resetField"))
    {
        reset_field(p, book, field.as_str().context("typography field")?)?;
    }
    let edits = legacy
        .as_mut()
        .and_then(V::as_object_mut)
        .and_then(|o| o.remove("typographyV2"));
    if patch.is_some_and(V::is_null) {
        // Preferences sync puts, not deletes. Publish an empty sparse override
        // so peers also forget v2 fields without changing unrelated keys.
        let stored = typography_v2(p, "book", book, None)?;
        if ps_sync_byos::valid_typography_v2(&stored) {
            p.db.execute(
                "UPDATE preferences SET value_json=?,revision=revision+1
               WHERE target_kind='book' AND target_id=? AND key='typography.v2'",
                params![json!({"version":2}).to_string(), book],
            )?;
        }
    }
    let mut prefs = legacy_typography(p, book, legacy.as_ref())?;
    let extra = typography_v2(p, "book", book, edits.as_ref())?;
    if ps_sync_byos::valid_typography_v2(&extra) && extra != json!({"version":2}) {
        prefs["typographyV2"] = extra;
    }
    Ok(prefs)
}

fn legacy_typography(p: &Partition, book: &str, patch: Option<&V>) -> Result<V> {
    let Some(patch) = patch else {
        let stored: Option<String> =
            p.db.query_row(
                "SELECT value_json FROM preferences
             WHERE target_kind='book' AND target_id=? AND key='typography.v1'",
                [book],
                |row| row.get(0),
            )
            .optional()?;
        return Ok(match stored {
            Some(data) => serde_json::from_str(&data)?,
            None => V::Null,
        });
    };
    if patch.is_null() {
        p.db.execute(
            // JSON null is an explicit reset. An enabled:false patch only merges the flag.
            "UPDATE preferences SET value_json='null',revision=revision+1
             WHERE target_kind='book' AND target_id=? AND key='typography.v1'",
            [book],
        )?;
        return Ok(V::Null);
    }
    validate_typography(patch)?;
    // Keep the merge and its revision in the same statement. An empty patch
    // opts in to per-book settings while still inheriting every global field.
    let data: String = p.db.query_row(
        "INSERT INTO preferences(target_kind,target_id,key,value_json)
         VALUES('book',?,'typography.v1',?)
         ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET
         value_json=json_patch(preferences.value_json,excluded.value_json),
         revision=preferences.revision+1 RETURNING value_json",
        params![book, patch.to_string()],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&data)?)
}

impl Client {
    pub(super) fn book_typography(&self, book: &str, patch: Option<&V>) -> Result<V> {
        let p = self.part(book)?;
        let tx = patch.map(|_| p.db.unchecked_transaction()).transpose()?;
        let prefs = typography(p, book, patch)?;
        if let Some(tx) = tx {
            let reference = Self::readable_book_ref(p, book)?.context("book unavailable")?;
            // A frame can precede its durable tombstone. Serialize the final
            // check and commit with the same gate used by the frame handler.
            let _gate = if p.scope == "device" {
                None
            } else {
                ensure!(!p.is_book_denied(book)?, "book unavailable");
                Some(crate::remote::lock_readable(
                    &self.reconciler,
                    book,
                    &reference,
                )?)
            };
            tx.commit()?;
        } else {
            self.ensure_readable(p, book)?;
        }
        Ok(prefs)
    }

    pub(super) fn book_journey(&self, book: &str, cursor: &V) -> Result<V> {
        let p = self.part(book)?;
        let mut summary = journey(p, book, cursor)?;
        summary["completedAt"] = if (summary["chaptersTotal"] != 0
            && summary["chaptersTotal"] == summary["chaptersCompleted"])
            || super::get(p, &format!("finished:{book}"), V::Null)? == true
        {
            super::get(p, &format!("completed_at:{book}"), V::Null)?
        } else {
            V::Null
        };
        self.ensure_readable(p, book)?;
        Ok(summary)
    }
}

fn timestamp(ms: i64) -> Result<String> {
    Ok(OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)?.format(&Rfc3339)?)
}

fn recent_sessions(p: &Partition, book: &str) -> Result<Vec<V>> {
    // Sort by end so even overlapping intervals are merged. A raw LIMIT would
    // truncate a continuous read split into many five-minute credits.
    let mut stmt = p.db.prepare(
        "SELECT started_at,ended_at,credited_seconds FROM reading_sessions
         WHERE book_id=? AND credited_seconds>0 ORDER BY ended_at DESC",
    )?;
    let mut rows = stmt.query([book])?;
    let mut intervals: Vec<(i64, i64, i64)> = Vec::with_capacity(3);
    while let Some(row) = rows.next()? {
        let start: i64 = row.get(0)?;
        let end: i64 = row.get(1)?;
        let seconds: i64 = row.get(2)?;
        if let Some(last) = intervals.last_mut()
            && last.0.saturating_sub(end) <= 300_000
        {
            last.0 = last.0.min(start);
            last.2 += seconds;
        } else if intervals.len() == 3 {
            break;
        } else {
            intervals.push((start, end, seconds));
        }
    }
    intervals
        .into_iter()
        .map(|(start, end, seconds)| {
            Ok(json!({"startedAt":timestamp(start)?, "endedAt":timestamp(end)?, "seconds":seconds}))
        })
        .collect()
}

fn journey(p: &Partition, book: &str, cursor: &V) -> Result<V> {
    let (round, seconds): (i64, i64) = p.db.query_row(
        "SELECT coalesce(r.reading_round,1),
                (SELECT coalesce(sum(credited_seconds),0) FROM reading_sessions WHERE book_id=b.id)
         FROM local_books b LEFT JOIN reading_progress r ON r.book_id=b.id WHERE b.id=?",
        [book],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let (marks, notes): (i64, i64) = p.db.query_row(
        "SELECT count(*) FILTER (WHERE kind='highlight'),
                count(*) FILTER (WHERE length(trim(note))>0)
         FROM marks WHERE book_id=? AND owned=1 AND state='active'
         AND kind IN ('highlight','note','book_note')",
        [book],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let (total, completed): (i64, i64) = p.db.query_row(
        "SELECT count(*),count(c.chapter_key) FROM spine_items s
         LEFT JOIN chapter_completions c ON c.book_id=s.book_id AND c.reading_round=?2
           AND c.chapter_key=coalesce(s.stable_chapter_key,s.href)
         WHERE s.book_id=?1",
        params![book, round],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let mut result = json!({
        "bookId":book, "totalCreditedSeconds":seconds, "recentSessions":recent_sessions(p, book)?,
        "markCount":marks, "noteCount":notes, "chaptersTotal":total, "chaptersCompleted":completed
    });
    if !cursor.is_null() {
        let offset = cursor.as_i64().filter(|n| *n >= 0).context("cursor")?;
        let mut stmt = p.db.prepare(
            "SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),
                    c.chapter_key IS NOT NULL
             FROM spine_items s
             LEFT JOIN chapter_completions c ON c.book_id=s.book_id AND c.reading_round=?2
               AND c.chapter_key=coalesce(s.stable_chapter_key,s.href)
             WHERE s.book_id=?1 ORDER BY s.ordinal LIMIT 40 OFFSET ?3",
        )?;
        let items = stmt
            .query_map(params![book, round, offset], |row| {
                Ok(
                    json!({"index":row.get::<_,i64>(0)?, "key":row.get::<_,String>(1)?,
                      "title":ps_db::safe_chapter_title(row.get_ref(2)?.as_str()?,row.get(0)?), "completed":row.get::<_,bool>(3)?}),
                )
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let next = offset + items.len() as i64;
        result["chapterItems"] = V::Array(items);
        result["nextCursor"] = json!((next < total).then_some(next));
    }
    Ok(result)
}

fn wish_item(item: &V) -> Result<V> {
    ensure!(matches!(
        text(item, "sourceKind")?,
        "coreading" | "booklist" | "salon_collection" | "salon_work"
    ));
    let mut result = json!({});
    for field in ["key", "sourceKind", "sourceId", "title", "createdAt"] {
        let value = text(item, field)?;
        ensure!(!value.trim().is_empty() && value.len() <= 4096);
        result[field] = json!(value);
    }
    for field in ["author", "workSlug", "postId", "bookId"] {
        if !item[field].is_null() {
            let value = text(item, field)?;
            ensure!(value.len() <= 2048);
            result[field] = json!(value);
        }
    }
    Ok(result)
}

fn wishlist_storage_key(item: &V) -> Result<String> {
    let tuple = [
        text(item, "sourceKind")?,
        text(item, "sourceId")?,
        text(item, "title")?,
        item["author"].as_str().unwrap_or_default(),
        item["workSlug"].as_str().unwrap_or_default(),
        item["postId"].as_str().unwrap_or_default(),
        item["bookId"].as_str().unwrap_or_default(),
    ];
    Ok(format!("wishlist.v2:{}", serde_json::to_string(&tuple)?))
}

// Resolve remote references, local ids and slugs in one pass, including
// tombstones whose book has already been purged from the account partition.
fn denied_references(p: &Partition) -> Result<HashSet<String>> {
    let mut denied = HashSet::new();
    let mut stmt = p.db.prepare(
        "SELECT book_ref,slug,NULL FROM denied_books WHERE account_scope=?1
         UNION ALL SELECT id,remote_ref,slug FROM local_books
         WHERE source_kind='reading_book' AND scope_key=?1 AND
         (status='taken_down' OR id IN (SELECT id FROM denied_local_books))",
    )?;
    let mut rows = stmt.query([&p.scope])?;
    while let Some(row) = rows.next()? {
        for i in 0..3 {
            if let Some(key) = row.get::<_, Option<String>>(i)? {
                denied.insert(key);
            }
        }
    }
    Ok(denied)
}

impl Client {
    pub(super) fn wishlist(&self, input: Option<&V>) -> Result<V> {
        let Some(p) = &self.account else {
            return Ok(json!([]));
        };
        let tx = p.db.unchecked_transaction()?;
        let legacy = tx
            .prepare("SELECT key,value FROM client_settings WHERE key GLOB 'wishlist.v1:*'")?
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (old_key, raw) in legacy {
            let Ok(item) = serde_json::from_str::<V>(&raw) else {
                continue;
            };
            let Ok(item) = wish_item(&item) else {
                continue;
            };
            let key = wishlist_storage_key(&item)?;
            tx.execute(
                "INSERT OR IGNORE INTO client_settings(key,value) VALUES(?,?)",
                params![key, item.to_string()],
            )?;
            tx.execute("DELETE FROM client_settings WHERE key=?", [old_key])?;
        }
        if let Some(input) = input {
            let item = &input["item"];
            let item = wish_item(item)?;
            let key = wishlist_storage_key(&item)?;
            match text(input, "action")? {
                "add" => {
                    ensure!(tx.query_row(
                        "SELECT julianday(?) IS NOT NULL",
                        [text(&item, "createdAt")?],
                        |row| row.get::<_, bool>(0),
                    )?);
                    tx.execute(
                        "INSERT OR IGNORE INTO client_settings(key,value) VALUES(?,?)",
                        params![key, item.to_string()],
                    )?;
                }
                "remove" => {
                    tx.execute("DELETE FROM client_settings WHERE key=?", [key])?;
                    tx.execute(
                        "DELETE FROM client_settings WHERE key=?",
                        [format!("wishlist.v1:{}", text(&item, "key")?)],
                    )?;
                }
                _ => anyhow::bail!("wish action"),
            }
        }

        let denied = denied_references(p)?;
        let mut visible = Vec::new();
        let mut revoked = Vec::new();
        {
            let mut stmt = tx.prepare(
                "SELECT key,value FROM client_settings WHERE key GLOB 'wishlist.v2:*'
                 ORDER BY julianday(json_extract(value,'$.createdAt')) DESC,key",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let item: V = serde_json::from_str(&row.get::<_, String>(1)?)?;
                let blocked =
                    |id: &str| denied.contains(id) || self.reconciler.lock().unwrap().denied(id);
                if item["bookId"].as_str().is_some_and(blocked)
                    || (item["sourceKind"] == "coreading" && blocked(text(&item, "sourceId")?))
                {
                    revoked.push(row.get::<_, String>(0)?);
                } else {
                    visible.push(item);
                }
            }
        }
        for key in revoked {
            tx.execute("DELETE FROM client_settings WHERE key=?", [key])?;
        }
        tx.commit()?;
        Ok(V::Array(visible))
    }
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn journey_merges_credits_before_limiting_and_pages_the_current_round() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(&root.path().join("personal"), "device")?;
        p.db.execute_batch(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('b','local','local:b','Book','EPUB',0);
             WITH RECURSIVE chapters(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM chapters WHERE i<40)
             INSERT INTO spine_items(id,book_id,ordinal,kind,href,stable_chapter_key,fts_rowid)
             SELECT 's'||i,'b',i,'chapter','c'||i,'k'||i,i+1 FROM chapters;
             INSERT INTO marks(id,book_id,kind,note,updated_at,owned) VALUES
             ('mine','b','highlight','note',0,1),('other','b','highlight','other',0,0),
             ('plain','b','highlight',NULL,0,1);",
        )?;
        p.complete("b", "k0", true)?;
        p.next_round("b")?;
        p.complete("b", "k40", true)?;
        for start in [0, 1_000_000, 2_639_999, 3_000_000, 3_360_000, 3_720_000] {
            p.record_session(&start.to_string(), "b", start, 60)?;
        }
        let summary = journey(&p, "b", &V::Null)?;
        assert!(summary.get("chapterItems").is_none());
        assert_eq!(summary["totalCreditedSeconds"], 360);
        assert_eq!(summary["recentSessions"].as_array().unwrap().len(), 3);
        assert_eq!(summary["recentSessions"][0]["seconds"], 180);
        assert_eq!(summary["markCount"], 2);
        assert_eq!(summary["noteCount"], 1);
        assert_eq!(summary["chaptersTotal"], 41);
        assert_eq!(summary["chaptersCompleted"], 1);
        let first = journey(&p, "b", &json!(0))?;
        assert_eq!(first["chapterItems"][0]["completed"], false);
        assert_eq!(first["nextCursor"], 40);
        let last = journey(&p, "b", &first["nextCursor"])?;
        assert_eq!(last["chapterItems"][0]["key"], "k40");
        assert_eq!(last["chapterItems"][0]["completed"], true);
        assert!(last["nextCursor"].is_null());
        assert!(journey(&p, "b", &json!(-1)).is_err());
        Ok(())
    }

    #[test]
    fn smart_and_builtin_fonts_round_trip_globally_and_per_book() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(root.path(), "device")?;
        for family in ["sans", "rounded"] {
            let v2 = json!({"version":2,"font":{"family":family,"publisherMode":"smart"}});
            typography_v2(&p, "global", "reader", Some(&v2))?;
            assert_eq!(typography_v2(&p, "global", "reader", None)?, v2);
            let patch = json!({"fontFamily":family,"typographyV2":v2});
            typography(&p, "b", Some(&patch))?;
            assert_eq!(typography(&p, "b", None)?, patch);
        }
        Ok(())
    }

    #[test]
    fn device_font_and_size_do_not_reset_a_peers_portable_family() -> Result<()> {
        use ps_sync_byos::{Journal, Segment};
        let root = tempfile::tempdir()?;
        let a = Partition::open(&root.path().join("a"), "device")?;
        let b = Partition::open(&root.path().join("b"), "device")?;
        super::super::prepare(&a)?;
        super::super::prepare(&b)?;
        let local = Journal::open(&a.db)?;
        let peer = Journal::open(&b.db)?;
        let source = json!({"fontFamily":"sans","fontSizePx":21,"typographyV2":{"version":2,
            "font":{"family":"sans","publisherMode":"smart","size":21}}});
        typography(&a, "b", Some(&source))?;
        local.capture_local()?;
        let first = Segment::new("a", 1, 1, None, &local.versions()?)?;
        peer.replay(&first.path, &first.bytes)?;
        peer.apply_cloud()?;
        let custom = "b".repeat(32);
        typography(
            &b,
            "b",
            Some(&json!({"fontFamily":custom,"fontSizePx":16,"typographyV2":
            {"version":2,"font":{"family":custom,"size":16},"layout":{"columns":"single"}}})),
        )?;
        peer.capture_local()?;
        assert_eq!(json!(peer.versions()?), json!(local.versions()?));
        typography(
            &a,
            "b",
            Some(&json!({"fontFamily":"rounded","typographyV2":{"version":2,
            "font":{"family":"rounded","weight":600}}})),
        )?;
        local.capture_local()?;
        let second = Segment::new("a", 1, 2, Some(&first.digest()), &local.versions()?)?;
        peer.replay(&second.path, &second.bytes)?;
        peer.apply_cloud()?;
        let prefs = typography(&b, "b", None)?;
        assert_eq!(prefs["fontFamily"], custom);
        assert_eq!(prefs["fontSizePx"], 16);
        assert_eq!(
            prefs["typographyV2"]["font"],
            json!({"family":custom,"publisherMode":"smart","size":16,"weight":600})
        );
        assert_eq!(prefs["typographyV2"]["layout"]["columns"], "single");
        peer.capture_local()?;
        assert_eq!(json!(peer.versions()?), json!(local.versions()?));
        Ok(())
    }

    #[test]
    fn book_typography_reset_and_reenable_survive_cloud_replay() -> Result<()> {
        use ps_sync_byos::{Journal, Segment};
        let root = tempfile::tempdir()?;
        let a = Partition::open(&root.path().join("a"), "device")?;
        let b = Partition::open(&root.path().join("b"), "device")?;
        super::super::prepare(&a)?;
        super::super::prepare(&b)?;
        let local = Journal::open(&a.db)?;
        let peer = Journal::open(&b.db)?;
        a.db.execute_batch(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
            VALUES('b','local','book','test','TXT',1)",
        )?;
        let initial = json!({"fontSizePx":21,"spreadColumns":2,"typographyV2":{"version":2,"layout":{"columns":"double"}}});
        let mut previous = None;
        for (i, patch) in [
            initial.clone(),
            json!({"enabled":false}),
            json!({"enabled":true}),
            V::Null,
            json!({}),
            json!({"lineHeight":1.7}),
        ]
        .into_iter()
        .enumerate()
        {
            let saved = typography(&a, "b", Some(&patch))?;
            let mut expected = patch.clone();
            if patch["enabled"].is_boolean() {
                expected = initial.clone();
                expected["enabled"] = patch["enabled"].clone();
            }
            assert_eq!(saved, expected);
            local.capture_local()?;
            let segment = Segment::new(
                "a",
                1,
                (i + 1) as u64,
                previous.as_deref(),
                &local.versions()?,
            )?;
            previous = Some(segment.digest());
            peer.replay(&segment.path, &segment.bytes)?;
            peer.apply_cloud()?;
            if i < 3 {
                expected = if i == 0 {
                    json!({})
                } else {
                    json!({"enabled":patch["enabled"]})
                };
            }
            assert_eq!(typography(&b, "b", None)?, expected);
        }
        Ok(())
    }

    #[test]
    fn account_settings_and_wishes_obey_reading_access() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().to_owned();
        let library = ps_db::Library::open(&root, "reader")?;
        let mut c = Client {
            personal: library.personal,
            account: Some(library.account),
            vault: ps_keystore::native::SystemStore,
            root,
            host: Default::default(),
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: false,
        };
        let p = c.account.as_ref().unwrap();
        super::super::prepare(p)?;
        p.db.execute_batch(
            "INSERT INTO local_books(id,remote_ref,source_kind,stable_identity,title,format,
                                     created_at,enrolled,status,slug)
             VALUES('b','ref','reading_book','reading:slug','Book','COREADING',0,1,'concluded','slug');",
        )?;
        assert!(c.book_typography("b", None)?.is_null());
        c.book_typography("b", Some(&json!({"fontSizePx":20})))?;
        c.book_typography("b", Some(&json!({"layoutMode":"vertical-rl"})))?;
        assert!(typography(&c.personal, "b", None)?.is_null());
        assert!(
            c.book_typography("b", Some(&json!({"fontSizePx":99})))
                .is_err()
        );
        assert!(
            c.book_typography("b", Some(&json!({"dayPaper":"warm"})))
                .is_err()
        );
        assert_eq!(
            c.book_typography("b", None)?,
            json!({"fontSizePx":20,"layoutMode":"vertical-rl"})
        );
        c.book_typography(
            "b",
            Some(&json!({"typographyV2":{"version":2,"layout":{"margins":{"right":12}}}})),
        )?;
        c.book_typography(
            "b",
            Some(&json!({"typographyV2":{"version":2,"layout":{"columns":"auto"}}})),
        )?;
        let saved = c.book_typography("b", Some(&json!({"lineHeight":1.8})))?;
        assert_eq!(
            saved["typographyV2"],
            json!({"version":2,"layout":{"columns":"auto","margins":{"right":12}}})
        );
        assert!(
            c.book_typography(
                "b",
                Some(&json!({"typographyV2":{"version":2,"layout":{"columns":"triple"}}}))
            )
            .is_err()
        );
        c.book_typography("b", Some(&json!({"spreadColumns":2})))?;
        let reset = c.book_typography("b", Some(&json!({"resetField":"columns"})))?;
        assert!(reset.get("spreadColumns").is_none());
        assert!(reset["typographyV2"]["layout"].get("columns").is_none());
        assert_eq!(reset["typographyV2"]["layout"]["margins"]["right"], 12);
        c.book_typography("b",Some(&json!({"marginLevel":"wide","typographyV2":{"version":2,"font":{"size":47.5,"weight":550},"paragraph":{"letterSpacing":-0.05}}})))?;
        let partial = c.book_typography(
            "b",
            Some(&json!({"resetFields":["size","left","letterSpacing"]})),
        )?;
        assert!(partial.get("fontSizePx").is_none() && partial.get("marginLevel").is_none());
        assert_eq!(partial["typographyV2"]["font"], json!({"weight":550}));
        assert_eq!(
            partial["typographyV2"]["layout"]["margins"],
            json!({"right":12})
        );
        assert!(
            partial["typographyV2"]["paragraph"]
                .get("letterSpacing")
                .is_none()
        );
        // Simulate a denial after each SQL mutation but before the final check.
        let original = c.book_typography("b", None)?;
        for (key, patch) in [
            ("typography.v1", json!({"fontSizePx":21})),
            ("typography.v1", V::Null),
            ("typography.v2", V::Null),
        ] {
            p.db.execute_batch(&format!(
                "CREATE TEMP TRIGGER deny_patch AFTER UPDATE ON preferences WHEN NEW.key='{key}' BEGIN
                    INSERT INTO denied_books(account_scope,book_ref,reason)
                    SELECT scope_key,remote_ref,'taken_down' FROM local_books WHERE id='b';
                 END;"
            ))?;
            let error = c.book_typography("b", Some(&patch)).unwrap_err();
            assert_eq!(error.to_string(), "book unavailable");
            p.db.execute_batch("DROP TRIGGER deny_patch")?;
            assert_eq!(c.book_typography("b", None)?, original);
        }
        let all = json!({"resetFields":[
            "family","publisherMode","size","weight","lineHeight","paragraphBefore",
            "paragraphAfter","letterSpacing","wordSpacing","firstLineIndent","textAlign",
            "left","right","top","bottom","columnGap","maxLineWidth","columns",
            "writingDirection","turnMode","motionSpeed"
        ]});
        let cleared = c.book_typography("b", Some(&all))?;
        assert!(cleared["typographyV2"]["font"]["weight"].is_null());
        assert!(cleared["typographyV2"]["layout"]["margins"]["right"].is_null());
        assert!(c.book_typography("b", Some(&V::Null))?.is_null());
        assert!(c.book_typography("b", None)?.is_null());

        let add = json!({"action":"add","item":{"sourceKind":"coreading","sourceId":"ref",
            "key":"coreading:ref","title":"Book","createdAt":"2026-01-02T03:04:05Z"}});
        c.wishlist(Some(&add))?;
        assert_eq!(c.wishlist(Some(&add))?, json!([add["item"]]));
        p.record_denied_book("ref", Some("slug"), "taken_down")?;
        assert!(c.book_typography("b", Some(&json!({}))).is_err());
        assert!(c.book_journey("b", &V::Null).is_err());
        assert_eq!(c.wishlist(None)?, json!([]));
        assert_eq!(c.wishlist(Some(&add))?, json!([]));
        c.account = None;
        assert_eq!(c.wishlist(Some(&add))?, json!([]));
        Ok(())
    }
}
