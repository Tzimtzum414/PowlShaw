use anyhow::Result;
use ps_db::*;
use rusqlite::{ffi, params};
use std::{
    ffi::{c_int, c_uint, c_void},
    sync::atomic::{AtomicUsize, Ordering},
};

struct StmtCounter<'a> {
    db: &'a rusqlite::Connection,
    count: Box<AtomicUsize>,
}

extern "C" fn trace_stmt_cb(
    _t: c_uint,
    ctx: *mut c_void,
    _p: *mut c_void,
    _x: *mut c_void,
) -> c_int {
    let counter = unsafe { &*(ctx as *const AtomicUsize) };
    counter.fetch_add(1, Ordering::SeqCst);
    0
}

impl<'a> StmtCounter<'a> {
    fn attach(db: &'a rusqlite::Connection) -> Self {
        let count = Box::new(AtomicUsize::new(0));
        let ptr = (&*count as *const AtomicUsize) as *mut c_void;
        unsafe {
            ffi::sqlite3_trace_v2(
                db.handle(),
                ffi::SQLITE_TRACE_STMT as c_uint,
                Some(trace_stmt_cb),
                ptr,
            );
        }
        Self { db, count }
    }
    fn reset(&self) {
        self.count.store(0, Ordering::SeqCst);
    }
    fn get(&self) -> usize {
        self.count.load(Ordering::SeqCst)
    }
}

impl Drop for StmtCounter<'_> {
    fn drop(&mut self) {
        unsafe {
            ffi::sqlite3_trace_v2(self.db.handle(), 0, None, std::ptr::null_mut());
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn seed_book(
    p: &Partition,
    id: &str,
    source_kind: &str,
    title: &str,
    enrolled: i64,
    status: &str,
    availability: &str,
    last_opened_at: Option<i64>,
) -> Result<()> {
    p.db.execute(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,imported_at,last_opened_at,enrolled,status,availability)
         VALUES(?1,?2,?1,?3,'TXT',1000,1000,?4,?5,?6,?7)",
        params![id, source_kind, title, last_opened_at, enrolled, status, availability],
    )?;
    Ok(())
}

fn seed_chapter(
    p: &Partition,
    book_id: &str,
    ordinal: usize,
    title: &str,
    paragraphs: &[&str],
    store_paragraphs_json: bool,
) -> Result<()> {
    let lines: Vec<String> = paragraphs.iter().map(|s| (*s).to_owned()).collect();
    let json = if store_paragraphs_json {
        Some(serde_json::to_string(&lines)?)
    } else {
        None
    };
    p.db.execute(
        "INSERT INTO spine_items(id,book_id,ordinal,kind,title,href,stable_chapter_key,fts_rowid,paragraphs_json)
         VALUES(?1,?2,?3,'chapter',?4,?5,?5,?3+1,?6)",
        params![
            format!("{book_id}-ch-{ordinal}"),
            book_id,
            ordinal,
            title,
            format!("ch-{ordinal}"),
            json,
        ],
    )?;
    index_chapter_fresh(&p.db, book_id, ordinal, &lines)?;
    Ok(())
}

fn reference_fts_search(p: &Partition, book: Option<&str>, term: &str) -> Result<Vec<SearchHit>> {
    let (predicate, query) = if term.chars().count() < 3 {
        ("instr(lower(j.value),lower(?1))>0", term.to_owned())
    } else {
        (
            "chapter_fts MATCH ?1",
            format!("\"{}\"", term.replace('"', "\"\"")),
        )
    };
    let sql = format!(
        "SELECT b.id,coalesce(o.title,b.title),s.ordinal,coalesce(s.title,''),m.paragraph,
                substr(j.value,max(1,instr(lower(j.value),lower(?3))-35),120)
         FROM chapter_fts f JOIN fts_map m ON m.id=f.rowid JOIN spine_items s ON s.id=m.spine_id
         JOIN local_books b ON b.id=s.book_id JOIN json_each(coalesce(s.paragraphs_json,ps_inflate(s.paragraphs_blob))) j ON j.key=m.paragraph
         LEFT JOIN book_metadata_overrides o ON o.book_id=b.id
         WHERE {predicate}
           AND (?2 IS NULL OR b.id=?2)
           AND b.status!='taken_down'
           AND b.availability!='quarantine'
           AND (b.source_kind IN ('local','personal_cloud')
                OR (b.source_kind='reading_book' AND b.enrolled=1))
         LIMIT 200"
    );
    Ok(p.db
        .prepare(&sql)?
        .query_map(params![query, book, term], |r| {
            Ok(SearchHit {
                book_id: r.get(0)?,
                book_title: r.get(1)?,
                chapter_index: r.get(2)?,
                chapter_title: r.get(3)?,
                paragraph_index: r.get(4)?,
                snippet: r.get(5)?,
                match_term: term.into(),
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

fn hits_tuple(hits: &[SearchHit]) -> Vec<(String, String, usize, String, usize, String, String)> {
    hits.iter()
        .map(|h| {
            (
                h.book_id.clone(),
                h.book_title.clone(),
                h.chapter_index,
                h.chapter_title.clone(),
                h.paragraph_index,
                h.snippet.clone(),
                h.match_term.clone(),
            )
        })
        .collect()
}

#[test]
fn search_parity_1_to_4_char_cjk_and_english_global_and_scoped() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(&dir.path().join("personal"), "device")?;

    seed_book(
        &p,
        "b1",
        "local",
        "红楼梦",
        0,
        "active",
        "ready",
        Some(3000),
    )?;
    seed_book(&p, "b2", "local", "三体", 0, "active", "ready", Some(2000))?;
    seed_book(
        &p,
        "b3",
        "local",
        "被下架",
        0,
        "taken_down",
        "ready",
        Some(1000),
    )?;
    seed_book(
        &p,
        "b4",
        "local",
        "隔离书",
        0,
        "active",
        "quarantine",
        Some(500),
    )?;
    p.override_metadata("b1", Some("红楼梦·校注版"), None, None, None)?;

    let long_prefix = "前文铺垫".repeat(15); // 60 CJK chars before match
    let long_suffix = "后续情节".repeat(30); // 120 CJK chars after match
    let long_para = format!("{long_prefix}宝玉问道：\"你是谁\\来处？\" HelloWorld {long_suffix}");

    seed_chapter(
        &p,
        "b1",
        0,
        "第一回",
        &[
            "满纸荒唐言，一把辛酸泪。",
            &long_para,
            "AbCdEf mixed case line for ASCII tests.",
        ],
        true,
    )?;
    seed_chapter(
        &p,
        "b1",
        1,
        "第二回",
        &[
            "贾雨村夤缘复旧职，林黛玉抛父进京都。",
            "天道酬勤，心诚则灵。",
        ],
        true,
    )?;
    seed_chapter(
        &p,
        "b2",
        0,
        "第一章",
        &[
            "不要回答！不要回答！不要回答！",
            "红岸基地的星空与hello世界，宝玉并未出现但有宝字。",
            "Another ab line and QUOTE \"x\" plus backslash \\y.",
        ],
        true,
    )?;
    seed_chapter(&p, "b3", 0, "禁章", &["宝玉 不要回答 hello"], true)?;
    seed_chapter(&p, "b4", 0, "隔章", &["宝玉 不要回答 hello"], true)?;

    let terms = [
        "宝",       // 1-char CJK
        "玉",       // 1-char CJK
        "宝玉",     // 2-char CJK
        "红岸",     // 2-char CJK
        "不要回",   // 3-char CJK
        "满纸荒唐", // 4-char CJK
        "不存在词", // 4-char no-hit
        "无",       // 1-char no-hit
        "a",        // 1-char ASCII
        "Ab",       // 2-char ASCII mixed case
        "hel",      // 3-char ASCII
        "Hello",    // 5-char ASCII mixed case
        "\"",       // 1-char JSON-escaped quote
        "\\",       // 1-char JSON-escaped backslash
        "\"x",      // 2-char quote + ascii
    ];

    for scope in [
        None,
        Some("b1"),
        Some("b2"),
        Some("b3"),
        Some("b4"),
        Some("missing"),
    ] {
        for term in terms {
            let actual = p.search(scope, term)?;
            let expected = reference_fts_search(&p, scope, term)?;
            assert_eq!(
                hits_tuple(&actual),
                hits_tuple(&expected),
                "mismatch for scope={scope:?} term={term:?}"
            );
        }
    }

    // Verify 200-hit cap parity
    seed_book(
        &p,
        "many",
        "local",
        "海量",
        0,
        "active",
        "ready",
        Some(4000),
    )?;
    let many_lines: Vec<String> = (0..260).map(|i| format!("第{i}段包含星辰大海")).collect();
    let many_refs: Vec<&str> = many_lines.iter().map(String::as_str).collect();
    seed_chapter(&p, "many", 0, "长章", &many_refs, true)?;
    for term in ["星", "星辰", "星辰大", "星辰大海"] {
        let scoped = p.search(Some("many"), term)?;
        let expected = reference_fts_search(&p, Some("many"), term)?;
        assert_eq!(scoped.len(), 200);
        assert_eq!(hits_tuple(&scoped), hits_tuple(&expected));
    }

    // Verify fallback when a book has paragraphs_json IS NULL (synthetic FTS-only book)
    seed_book(
        &p,
        "synth",
        "local",
        "合成书",
        0,
        "active",
        "ready",
        Some(5000),
    )?;
    seed_chapter(&p, "synth", 0, "合成章", &["合成文本甲乙丙"], false)?;
    for scope in [Some("synth"), None] {
        for term in ["甲", "甲乙", "甲乙丙"] {
            let actual = p.search(scope, term)?;
            let expected = reference_fts_search(&p, scope, term)?;
            assert_eq!(hits_tuple(&actual), hits_tuple(&expected));
            assert!(!actual.is_empty());
        }
    }

    Ok(())
}

#[test]
fn books_filtered_parity_and_constant_query_count() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(&dir.path().join("personal"), "device")?;

    p.save_group("g1", "文学", 10)?;
    p.save_group("g2", "科幻", 5)?;
    p.save_group("g_del", "已删", 1)?;
    p.delete_group("g_del")?;

    for i in 0..60usize {
        let id = format!("book_{i:03}");
        seed_book(
            &p,
            &id,
            "local",
            &format!("Title {i}"),
            0,
            "active",
            "ready",
            Some((i as i64) * 1000),
        )?;
        for ch in 0..4usize {
            seed_chapter(&p, &id, ch, &format!("Ch {ch} of {i}"), &["正文内容"], true)?;
        }
        if i % 2 == 0 {
            p.membership("g1", &id, true)?;
            p.membership("g2", &id, true)?;
        }
        if i % 3 == 0 {
            p.complete(&id, "ch-0", true)?;
            p.complete(&id, "ch-1", true)?;
        }
        if i % 5 == 0 {
            p.navigate_locator(
                &id,
                &TextLocator {
                    chapter_index: 2,
                    chapter_key: "ch-2".into(),
                    paragraph_index: 0,
                    offset_utf16: 3,
                },
            )?;
        } else if i % 7 == 0 {
            p.navigate(&id, 1, 0)?;
        }
    }
    seed_book(
        &p,
        "hidden_q",
        "local",
        "Quarantine",
        0,
        "active",
        "quarantine",
        Some(999999),
    )?;
    seed_book(
        &p,
        "hidden_td",
        "local",
        "TakenDown",
        0,
        "taken_down",
        "ready",
        Some(999998),
    )?;

    let counter = StmtCounter::attach(&p.db);

    // Empty filter: 0 SQL queries
    counter.reset();
    assert!(p.books_filtered(Some(&[]))?.is_empty());
    assert_eq!(counter.get(), 0);

    // Full 60-book shelf: constant <= 4 SQL statements (NOT 3*60+1 = 181!)
    counter.reset();
    let all = p.books()?;
    let full_stmts = counter.get();
    assert_eq!(all.len(), 60);
    assert!(
        full_stmts <= 4,
        "expected <= 4 SQL statements for 60 books, got {full_stmts}"
    );

    // Verify ordering, group_ids sort_order (g2 sort_order=5 before g1 sort_order=10),
    // locators, and legacy fallback
    let b0 = all.iter().find(|b| b.id == "book_000").unwrap();
    assert_eq!(b0.group_ids, vec!["g2", "g1"]);
    assert_eq!(b0.total_chapters, 4);
    assert_eq!(b0.completed_chapter_keys, vec!["ch-0", "ch-1"]);
    assert_eq!(b0.progress_percent, 50.0);
    assert!(!b0.is_finished);
    assert_eq!(b0.current_chapter_index, 2);
    assert_eq!(b0.current_chapter_title, "Ch 2 of 0");
    assert_eq!(
        b0.current_locator,
        Some(TextLocator {
            chapter_index: 2,
            chapter_key: "ch-2".into(),
            paragraph_index: 0,
            offset_utf16: 3,
        })
    );
    assert_eq!(b0.furthest_locator, b0.current_locator);

    // Legacy navigate row has current_chapter_index=1 but current_locator=None
    let b7 = all.iter().find(|b| b.id == "book_007").unwrap();
    assert_eq!(b7.current_chapter_index, 1);
    assert_eq!(b7.current_chapter_title, "Ch 1 of 7");
    assert_eq!(b7.current_locator, None);
    assert_eq!(b7.furthest_locator, None);

    // Single-book filtered query: <= 4 statements, exact JSON parity with full books()
    counter.reset();
    let single = p.books_filtered(Some(&["book_000".into()]))?;
    let single_stmts = counter.get();
    assert_eq!(single.len(), 1);
    assert!(single_stmts <= 4);
    assert_eq!(serde_json::to_value(&single[0])?, serde_json::to_value(b0)?);

    // Duplicate IDs & unknown IDs in filter
    let subset = p.books_filtered(Some(&[
        "book_007".into(),
        "book_000".into(),
        "book_000".into(),
        "nonexistent".into(),
    ]))?;
    assert_eq!(subset.len(), 2);

    // Detach trace before EXPLAIN QUERY PLAN check
    drop(counter);
    let plan: Vec<String> =
        p.db.prepare(
            "EXPLAIN QUERY PLAN
             SELECT b.id FROM local_books b
             WHERE b.id IN (SELECT value FROM json_each(?1))",
        )?
        .query_map(["[\"book_000\"]"], |r| r.get::<_, String>(3))?
        .collect::<rusqlite::Result<_>>()?;
    let plan_joined = plan.join(" | ");
    assert!(
        plan_joined.contains("SEARCH b USING") && !plan_joined.contains("SCAN b"),
        "expected indexed SEARCH on local_books, got: {plan_joined}"
    );

    Ok(())
}

#[test]
fn navigate_locator_current_vs_furthest_and_legacy_compat() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(&dir.path().join("personal"), "device")?;
    seed_book(&p, "b", "local", "Book", 0, "active", "ready", None)?;
    for ch in 0..5 {
        seed_chapter(
            &p,
            "b",
            ch,
            &format!("Chapter {ch}"),
            &["p0", "p1", "p2"],
            true,
        )?;
    }

    let loc = |ch, para, u16_off| TextLocator {
        chapter_index: ch,
        chapter_key: format!("ch-{ch}"),
        paragraph_index: para,
        offset_utf16: u16_off,
    };

    // Out-of-range chapter fails closed
    assert!(p.navigate_locator("b", &loc(99, 0, 0)).is_err());

    // Initial navigation sets both current and furthest
    p.navigate_locator("b", &loc(1, 2, 10))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(1, 2, 10)));
    assert_eq!(book.furthest_locator, Some(loc(1, 2, 10)));
    assert!(book.last_opened_at.is_some());

    // Advance within same paragraph (offset_utf16 increases)
    p.navigate_locator("b", &loc(1, 2, 42))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(1, 2, 42)));
    assert_eq!(book.furthest_locator, Some(loc(1, 2, 42)));

    // Advance within same chapter (paragraph_index increases)
    p.navigate_locator("b", &loc(1, 5, 0))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(1, 5, 0)));
    assert_eq!(book.furthest_locator, Some(loc(1, 5, 0)));

    // Advance to later chapter
    p.navigate_locator("b", &loc(3, 1, 8))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(3, 1, 8)));
    assert_eq!(book.furthest_locator, Some(loc(3, 1, 8)));

    // Jump backward within same paragraph -> current updates, furthest stays (3, 1, 8)
    p.navigate_locator("b", &loc(3, 1, 2))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(3, 1, 2)));
    assert_eq!(book.furthest_locator, Some(loc(3, 1, 8)));

    // Jump backward to earlier paragraph -> current updates, furthest stays (3, 1, 8)
    p.navigate_locator("b", &loc(3, 0, 999))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(3, 0, 999)));
    assert_eq!(book.furthest_locator, Some(loc(3, 1, 8)));

    // Jump backward to earlier chapter -> current updates, furthest stays (3, 1, 8)
    p.navigate_locator("b", &loc(0, 9, 99))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(0, 9, 99)));
    assert_eq!(book.furthest_locator, Some(loc(3, 1, 8)));

    // next_round resets locators so new round can track furthest from 0 again
    p.next_round("b")?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, None);
    assert_eq!(book.furthest_locator, None);
    p.navigate_locator("b", &loc(0, 1, 5))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(0, 1, 5)));
    assert_eq!(book.furthest_locator, Some(loc(0, 1, 5)));

    // clear_progress resets everything
    p.clear_progress("b")?;
    assert_eq!(p.books()?[0].current_locator, None);

    // Legacy navigate upgrade path
    p.navigate("b", 2, 50)?;
    let book = &p.books()?[0];
    assert_eq!(book.current_chapter_index, 2);
    assert_eq!(book.current_locator, None);
    assert_eq!(book.furthest_locator, None);

    // Behind legacy offset 50 in same chapter: furthest does NOT regress
    p.navigate_locator("b", &loc(2, 0, 10))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(2, 0, 10)));
    assert_eq!(book.furthest_locator, None); // still legacy (2, 50)

    // Ahead of legacy offset 50 in same chapter: upgrades furthest cleanly
    p.navigate_locator("b", &loc(2, 1, 0))?;
    let book = &p.books()?[0];
    assert_eq!(book.current_locator, Some(loc(2, 1, 0)));
    assert_eq!(book.furthest_locator, Some(loc(2, 1, 0)));

    Ok(())
}

#[test]
fn stats_counts_and_daily_reading_stats_parity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(&dir.path().join("personal"), "device")?;

    // b_done: 2 chapters, both done -> finished
    seed_book(
        &p,
        "b_done",
        "local",
        "Done",
        0,
        "active",
        "ready",
        Some(100),
    )?;
    seed_chapter(&p, "b_done", 0, "c0", &["a"], true)?;
    seed_chapter(&p, "b_done", 1, "c1", &["b"], true)?;
    p.complete("b_done", "ch-0", true)?;
    p.complete("b_done", "ch-1", true)?;

    // b_part: 2 chapters, 1 done -> not finished
    seed_book(
        &p,
        "b_part",
        "local",
        "Part",
        0,
        "active",
        "ready",
        Some(200),
    )?;
    seed_chapter(&p, "b_part", 0, "c0", &["a"], true)?;
    seed_chapter(&p, "b_part", 1, "c1", &["b"], true)?;
    p.complete("b_part", "ch-0", true)?;

    // b_empty: 0 chapters -> not finished
    seed_book(
        &p,
        "b_empty",
        "local",
        "Empty",
        0,
        "active",
        "ready",
        Some(300),
    )?;

    // b_round2: finished in round 1, then advanced to round 2 -> NOT finished
    seed_book(
        &p,
        "b_r2",
        "local",
        "Round2",
        0,
        "active",
        "ready",
        Some(400),
    )?;
    seed_chapter(&p, "b_r2", 0, "c0", &["a"], true)?;
    p.complete("b_r2", "ch-0", true)?;
    p.next_round("b_r2")?;

    // b_quarantine: finished, but quarantined -> excluded
    seed_book(
        &p,
        "b_q",
        "local",
        "Q",
        0,
        "active",
        "quarantine",
        Some(500),
    )?;
    seed_chapter(&p, "b_q", 0, "c0", &["a"], true)?;
    p.complete("b_q", "ch-0", true)?;

    // Marks: 2 active owned (1 attached, 1 detached), 1 non-owned, 1 inactive
    p.db.execute_batch(
        "INSERT INTO marks(id,book_id,kind,note,owned,state,updated_at) VALUES
          ('m1','b_done','note','ok',1,'active',1),
          ('m2',NULL,'note','detached',1,'active',2),
          ('m3','b_done','note','other',0,'active',3),
          ('m4','b_done','note','deleted',1,'deleted',4);",
    )?;

    let (finished, marks_count) = p.stats_counts()?;
    let expected_finished = p.books()?.iter().filter(|b| b.is_finished).count();
    assert_eq!(finished, expected_finished);
    assert_eq!(finished, 1);
    assert_eq!(marks_count, 2);

    // Reading sessions across 2 days + multiple sessions same day/book + detached session
    let day1 = 1_700_000_000_000i64;
    let day2 = day1 + 86_400_000;
    p.record_session("s1", "b_done", day1, 120)?;
    p.record_session("s2", "b_done", day1 + 60_000, 180)?;
    p.record_session("s3", "b_part", day1 + 120_000, 60)?;
    p.record_session("s4", "b_done", day2, 240)?;
    p.db.execute(
        "INSERT INTO reading_sessions(id,book_id,started_at,ended_at,active_spans_json,credited_seconds,sync_state)
         VALUES('s5',NULL,?1,?2,'[]',45,'pending')",
        params![day2 + 1000, day2 + 46_000],
    )?;

    let stats = p.daily_reading_stats()?;
    assert_eq!(stats.len(), 4);
    let total_secs: u64 = stats.iter().map(|(_, s, _)| *s).sum();
    assert_eq!(total_secs, 120 + 180 + 60 + 240 + 45);
    assert!(stats.iter().any(|(_, s, b)| b == "b_done" && *s == 300));
    assert!(stats.iter().any(|(_, s, b)| b == "b_part" && *s == 60));
    assert!(stats.iter().any(|(_, s, b)| b.is_empty() && *s == 45));

    Ok(())
}

#[test]
fn pragmas_index_replace_and_golden_kv_fast_delete() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(&dir.path().join("personal"), "device")?;

    let busy: i64 =
        p.db.pragma_query_value(None, "busy_timeout", |r| r.get(0))?;
    assert!(busy >= 3000);
    seed_book(&p, "b1", "local", "B1", 0, "active", "ready", None)?;
    seed_book(&p, "b2", "local", "B2", 0, "active", "ready", None)?;
    seed_chapter(&p, "b1", 0, "C0", &["旧版本内容"], true)?;
    assert_eq!(p.search(Some("b1"), "旧版本")?.len(), 1);

    // Replace existing chapter via index_chapter (delete-before-insert)
    index_chapter(&p.db, "b1", 0, &["新版本内容".into()])?;
    p.db.execute(
        "UPDATE spine_items SET paragraphs_json=?1 WHERE book_id='b1' AND ordinal=0",
        [serde_json::to_string(&["新版本内容"])?],
    )?;
    assert!(p.search(Some("b1"), "旧版本")?.is_empty());
    assert_eq!(p.search(Some("b1"), "新版本")?.len(), 1);

    // Non-canonical JSON in golden_kv.state_v1 with only "b1" (NOT "b2")
    let raw_state =
        r#"{  "books": [ {"id":"b1"} ],  "marks": [], "progress": {"b1":{}}, "memos": {}  }"#;
    p.db.execute(
        "INSERT INTO golden_kv(key,value_json) VALUES('state_v1',?1)",
        [raw_state],
    )?;

    // Deleting b2 should skip parsing/rewriting state_v1 completely (whitespace untouched!)
    p.delete_book("b2")?;
    let after_b2: String = p.db.query_row(
        "SELECT value_json FROM golden_kv WHERE key='state_v1'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(after_b2, raw_state);

    // Deleting b1 MUST parse and strip b1 from state_v1
    p.delete_book("b1")?;
    let after_b1: String = p.db.query_row(
        "SELECT value_json FROM golden_kv WHERE key='state_v1'",
        [],
        |r| r.get(0),
    )?;
    assert!(!after_b1.contains("b1"));

    Ok(())
}

#[test]
fn global_short_search_parity_at_scale() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(&dir.path().join("personal"), "device")?;
    let tx = p.db.unchecked_transaction()?;
    for b in 0..5usize {
        let bid = format!("scale_{b}");
        tx.execute(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,imported_at)
             VALUES(?1,'local',?1,?2,'TXT',1000,1000)",
            params![bid, format!("Scale Book {b}")],
        )?;
        for ch in 0..40usize {
            let mut lines = Vec::with_capacity(25);
            for para in 0..25usize {
                if b == 4 && ch == 39 && para == 24 {
                    lines.push("稀缺锚点：青冥长风破浪会有时。".to_owned());
                } else if ch % 10 == 0 && para == 5 {
                    lines.push(format!("第{b}卷第{ch}章出现了微光与风声。"));
                } else {
                    lines.push(format!(
                        "常规填充段落编号{b}-{ch}-{para}，用于模拟多书全文检索。"
                    ));
                }
            }
            tx.execute(
                "INSERT INTO spine_items(id,book_id,ordinal,kind,title,href,stable_chapter_key,fts_rowid,paragraphs_json)
                 VALUES(?1,?2,?3,'chapter',?4,?5,?5,?3+1,?6)",
                params![
                    format!("{bid}-c{ch}"),
                    bid,
                    ch,
                    format!("第{ch}章"),
                    format!("ch-{ch}"),
                    serde_json::to_string(&lines)?,
                ],
            )?;
            index_chapter_fresh(&tx, &bid, ch, &lines)?;
        }
    }
    tx.commit()?;

    for scope in [None, Some("scale_4"), Some("scale_0")] {
        for term in ["青", "青冥", "微光", "风", "不存在"] {
            let actual = p.search(scope, term)?;
            let expected = reference_fts_search(&p, scope, term)?;
            assert_eq!(
                hits_tuple(&actual),
                hits_tuple(&expected),
                "scale parity mismatch for scope={scope:?} term={term:?}"
            );
        }
    }
    Ok(())
}

#[test]
fn detach_and_delete_cleans_bookmark_locator_and_locator_offset_saturates() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(&dir.path().join("personal"), "device")?;
    seed_book(
        &p,
        "b1",
        "local",
        "Book 1",
        0,
        "active",
        "ready",
        Some(1000),
    )?;
    seed_book(&p, "b2", "local", "Book 2", 0, "active", "ready", Some(900))?;
    seed_chapter(&p, "b1", 0, "Ch 0", &["Alpha"], true)?;
    seed_chapter(&p, "b2", 0, "Ch 0", &["Beta"], true)?;

    // Large paragraph offsets must saturate instead of wrapping to 0.
    p.navigate_locator(
        "b1",
        &TextLocator {
            chapter_index: 0,
            chapter_key: "ch-0".into(),
            paragraph_index: usize::MAX,
            offset_utf16: 0,
        },
    )?;
    let furthest_offset: i64 = p.db.query_row(
        "SELECT furthest_offset FROM reading_progress WHERE book_id='b1'",
        [],
        |r| r.get(0),
    )?;
    assert!(
        furthest_offset > 0,
        "expected saturated positive furthest_offset, got {furthest_offset}"
    );

    // Bookmark locators for deleted book must be purged from preferences; other books untouched.
    p.db.execute(
        "INSERT INTO bookmarks VALUES('bm1','b1',0,'ch-0','Ch 0','Alpha',1000),('bm2','b2',0,'ch-0','Ch 0','Beta',1000)",
        [],
    )?;
    p.db.execute(
        "INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book','b1','bookmark.locator:bm1','{\"chapterIndex\":0}'),('book','b2','bookmark.locator:bm2','{\"chapterIndex\":0}')",
        [],
    )?;
    p.delete_book("b1")?;
    let rem_b1: i64 = p.db.query_row(
        "SELECT count(*) FROM preferences WHERE key='bookmark.locator:bm1'",
        [],
        |r| r.get(0),
    )?;
    let rem_b2: i64 = p.db.query_row(
        "SELECT count(*) FROM preferences WHERE key='bookmark.locator:bm2'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(rem_b1, 0);
    assert_eq!(rem_b2, 1);
    Ok(())
}

fn fts_cursor(p: &Partition, book: &str) -> Result<(usize, usize)> {
    Ok(p.db.query_row(
        "SELECT next_ordinal,next_paragraph FROM pending_fts_index WHERE book_id=?",
        [book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?)
}

// A real clock may yield early. Bound the loop by the fixture's work even
// when every transaction advances just one slot, deletion or empty chapter.
fn finish_fts_book(p: &mut Partition, book: &str, limit: usize, max_steps: usize) -> Result<usize> {
    let mut total = 0;
    for _ in 0..max_steps {
        let (inserted, more) = p.drain_pending_fts_chunk(limit)?;
        assert!(inserted <= limit);
        assert_eq!(more, p.pending_fts_count()? > 0);
        total += inserted;
        if !p.is_book_fts_pending(book)? {
            return Ok(total);
        }
    }
    panic!("FTS job for {book} failed to make progress")
}

#[test]
fn deferred_index_searches_the_whole_spine_and_resumes_mid_chapter() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    seed_book(&p, "b", "local", "Book", 0, "active", "ready", None)?;
    p.override_metadata("b", Some("Override"), None, None, None)?;
    for (ordinal, kind, lines) in [
        (0, "chapter", vec!["Needle"; 65]),
        (2, "comic_page", vec![" ", "needle caption"]),
        (3, "chapter", vec!["final needle"]),
    ] {
        p.db.execute(
            "INSERT INTO spine_items(id,book_id,ordinal,kind,title,href,fts_rowid,paragraphs_json)
             VALUES(?1,'b',?2,?3,?1,?1,?2+1,?4)",
            params![
                format!("ch-{ordinal}"),
                ordinal,
                kind,
                serde_json::to_string(&lines)?
            ],
        )?;
    }
    p.queue_deferred_fts("b")?;
    assert_eq!(p.pending_fts_count()?, 1);
    assert!(p.is_book_fts_pending("b")?);
    assert!(p.search_page(None, "needle", None)?.hits.is_empty());
    let before = p.search_page(Some("b"), "needle", None)?;
    assert_eq!(before.hits.len(), 67);
    assert_eq!(before.hits[0].book_title, "Override");
    assert_eq!(p.drain_pending_fts_chunk(1)?, (1, true));
    assert_eq!(p.search(None, "needle")?.len(), 1);
    assert_eq!(fts_cursor(&p, "b")?, (0, 1));
    drop(p);

    let mut p = Partition::attach(dir.path(), "device")?;
    assert_eq!(fts_cursor(&p, "b")?, (0, 1));
    let cursor = Some(SearchCursor {
        chapter_index: 0,
        paragraph_index: 64,
        direction: SearchDirection::Later,
    });
    let rest = p.search_page(Some("b"), "needle", cursor)?;
    assert_eq!(rest.hits.len(), 2);
    assert_eq!(rest.hits[0].chapter_index, 2);
    assert_eq!(rest.hits[0].paragraph_index, 1);
    assert_eq!(finish_fts_book(&mut p, "b", 64, 67)?, 66);
    assert_eq!(p.drain_pending_fts_chunk(64)?, (0, false));
    assert!(!p.is_book_fts_pending("b")?);
    let after = p.search_page(None, "needle", None)?;
    assert_eq!(hits_tuple(&after.hits), hits_tuple(&before.hits));
    // Requeueing replaces existing paragraphs and preserves comic offsets.
    p.queue_deferred_fts("b")?;
    assert_eq!(finish_fts_book(&mut p, "b", 67, 67 + 68)?, 67);
    assert_eq!(
        hits_tuple(&p.search(None, "needle")?),
        hits_tuple(&before.hits)
    );
    assert_eq!(
        p.db.query_row("SELECT count(*) FROM chapter_fts", [], |r| r
            .get::<_, usize>(0))?,
        67
    );
    Ok(())
}

#[test]
fn deferred_fts_splits_179_then_1200_and_preserves_the_exact_resume_slot() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    seed_book(&p, "b", "local", "Book", 0, "active", "ready", None)?;
    p.db.execute(
        "INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
         VALUES('a','b',0,'chapter','a',1,?1),('z','b',9,'chapter','z',2,?2)",
        params![
            serde_json::to_string(&vec!["first"; 179])?,
            serde_json::to_string(&vec!["second"; 1200])?
        ],
    )?;
    p.queue_deferred_fts("b")?;
    // Stop at exactly 180 source slots even if the time limit fires first.
    let mut remaining = 180;
    while remaining > 0 {
        let (inserted, more) = p.drain_pending_fts_chunk(remaining)?;
        assert!(more && (1..=remaining).contains(&inserted));
        remaining -= inserted;
    }
    assert_eq!(fts_cursor(&p, "b")?, (9, 1));
    assert!(p.prioritize_fts_book("b")?);
    drop(p);
    let mut p = Partition::open(dir.path(), "device")?;
    assert_eq!(fts_cursor(&p, "b")?, (9, 1));
    assert_eq!(finish_fts_book(&mut p, "b", 180, 1199)?, 1199);
    let mut stmt =
        p.db.prepare("SELECT ordinal,paragraph,json_extract(coalesce(s.paragraphs_json,ps_inflate(s.paragraphs_blob)),'$['||m.paragraph||']') FROM fts_map m JOIN spine_items s ON s.id=m.spine_id ORDER BY ordinal,paragraph")?;
    let mut rows = stmt.query([])?;
    for (ordinal, count, body) in [(0, 179, "first"), (9, 1200, "second")] {
        for index in 0..count {
            let row = rows.next()?.expect("missing paragraph");
            assert_eq!(
                (
                    row.get::<_, i32>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get_ref(2)?.as_str()?
                ),
                (ordinal, index, body)
            );
        }
    }
    assert!(rows.next()?.is_none());
    Ok(())
}

#[test]
fn deferred_fts_visits_at_most_four_empty_or_malformed_chapters_per_commit() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    seed_book(&p, "b", "local", "Book", 0, "active", "ready", None)?;
    p.db.execute_batch(
        "WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<349)
         INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
         SELECT 'c'||n,'b',n,'chapter','c'||n,n,CASE n%2 WHEN 0 THEN '[]' ELSE '{' END FROM seq",
    )?;
    p.queue_deferred_fts("b")?;
    let mut visited = 0;
    while visited < 350 {
        let (inserted, more) = p.drain_pending_fts_chunk(180)?;
        assert_eq!(inserted, 0);
        let next = if more {
            let (ordinal, paragraph) = fts_cursor(&p, "b")?;
            assert_eq!(paragraph, 0);
            assert!(ordinal < 350);
            ordinal
        } else {
            350
        };
        assert!((visited + 1..=visited + 4).contains(&next));
        visited = next;
    }
    assert_eq!(p.pending_fts_count()?, 0);
    Ok(())
}

#[test]
fn deferred_jobs_skip_missing_pending_and_taken_down_books() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    seed_book(&p, "gone", "local", "Gone", 0, "active", "ready", None)?;
    seed_book(&p, "td", "local", "Denied", 0, "taken_down", "ready", None)?;
    p.stage_remove_books(&["gone"], RemoveMode::RemoveEntry)?;
    for id in ["gone", "td"] {
        p.db.execute(
            "INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
             VALUES(?1,?1,0,'chapter',?1,1,'[\"needle\"]')",
            [id],
        )?;
        p.queue_deferred_fts(id)?;
        assert!(p.search(Some(id), "needle")?.is_empty());
    }
    p.queue_deferred_fts("missing")?;
    assert_eq!(p.drain_pending_fts_chunk(64)?, (0, true));
    assert_eq!(p.drain_pending_fts_chunk(64)?, (0, true));
    assert_eq!(p.drain_pending_fts_chunk(64)?, (0, false));
    assert_eq!(
        p.db.query_row("SELECT count(*) FROM chapter_fts", [], |r| r
            .get::<_, usize>(0))?,
        0
    );
    Ok(())
}

#[test]
fn prioritizing_a_newer_book_preserves_progress_and_leaves_other_jobs_queued() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    for id in ["old", "new"] {
        seed_book(&p, id, "local", id, 0, "active", "ready", None)?;
        p.db.execute(
            "INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
             VALUES(?1,?1,0,'chapter',?1,1,'[\"needle\"]')",
            [id],
        )?;
        p.queue_deferred_fts(id)?;
    }
    // Force distinct ages even when the imports share a clock tick.
    p.db.execute_batch(
        "UPDATE pending_fts_index SET queued_at=CASE book_id WHEN 'old' THEN 1 ELSE 2 END;
         INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
         VALUES('more','new',1,'chapter','more',2,'[\"next needle\"]');",
    )?;
    p.db.execute(
        "UPDATE spine_items SET paragraphs_json=? WHERE id='new'",
        [serde_json::to_string(&["needle"; 64][..])?],
    )?;
    assert!(!p.prioritize_fts_book("absent")?);
    assert!(p.prioritize_fts_book("new")?);
    let (first, more) = p.drain_pending_fts_chunk(64)?;
    assert!(more && (1..=64).contains(&first));
    assert_eq!(p.search(None, "needle")?[0].book_id, "new");
    let cursor = fts_cursor(&p, "new")?;
    assert_eq!(cursor, if first == 64 { (1, 0) } else { (0, first) });
    assert!(p.prioritize_fts_book("new")?);
    assert_eq!(fts_cursor(&p, "new")?, cursor);
    assert_eq!(finish_fts_book(&mut p, "new", 64, 65 - first)?, 65 - first);
    assert!(!p.prioritize_fts_book("new")?);
    assert!(p.is_book_fts_pending("old")?);
    assert_eq!(p.drain_pending_fts_chunk(64)?, (1, false));
    assert_eq!(p.search(None, "needle")?.len(), 66);
    Ok(())
}

#[test]
fn zero_chapters_empty_text_and_blank_comics_finish_without_hits() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    for id in ["empty", "text", "comic"] {
        seed_book(&p, id, "local", id, 0, "active", "ready", None)?;
    }
    p.db.execute_batch(
        r#"INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
           VALUES('t','text',0,'chapter','t',1,'[]'),
                 ('a','comic',0,'comic_page','a',1,'[""," ","\t"]'),
                 ('b','comic',4,'comic_page','b',2,'[]');"#,
    )?;
    for (id, steps) in [("empty", 1), ("text", 1), ("comic", 4)] {
        p.queue_deferred_fts(id)?;
        assert_eq!(finish_fts_book(&mut p, id, 0, steps)?, 0);
        assert!(!p.is_book_fts_pending(id)?);
    }
    assert_eq!(p.pending_fts_count()?, 0);
    assert!(
        p.db.query_row("SELECT NOT EXISTS(SELECT 1 FROM chapter_fts)", [], |r| r
            .get::<_, bool>(
            0
        ))?
    );
    Ok(())
}

#[test]
fn malformed_cache_cannot_block_valid_chapters_or_the_next_book() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    for id in ["mixed", "other"] {
        seed_book(&p, id, "local", id, 0, "active", "ready", None)?;
        p.queue_deferred_fts(id)?;
    }
    p.db.execute_batch(
        r#"INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
           VALUES('a','mixed',0,'chapter','a',1,'["needle"'),
                 ('b','mixed',1,'comic_page','b',2,'["needle",false]'),
                 ('c','mixed',2,'chapter','c',3,CAST(x'FF' AS TEXT)),
                 ('d','mixed',3,'chapter','d',4,'["valid needle"]'),
                 ('e','other',0,'chapter','e',1,'["another needle"]');"#,
    )?;
    index_chapter(&p.db, "mixed", 0, &["stale".to_owned()])?;
    assert!(p.prioritize_fts_book("mixed")?);
    let hits = p.search(Some("mixed"), "needle")?;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].chapter_index, 3);
    assert_eq!(finish_fts_book(&mut p, "mixed", 64, 5)?, 1);
    assert!(!p.is_book_fts_pending("mixed")?);
    assert!(p.is_book_fts_pending("other")?);
    assert!(p.search(None, "stale")?.is_empty());
    assert_eq!(p.drain_pending_fts_chunk(64)?, (1, false));
    assert_eq!(p.search(None, "needle")?.len(), 2);
    // Clearing the old hit also consumes budget, even with no readable chapters.
    p.db.execute(
        "UPDATE spine_items SET paragraphs_json='{' WHERE book_id='mixed'",
        [],
    )?;
    p.queue_deferred_fts("mixed")?;
    assert_eq!(finish_fts_book(&mut p, "mixed", 0, 5)?, 0);
    let remaining = p.search(None, "needle")?;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].book_id, "other");
    assert_eq!(p.pending_fts_count()?, 0);
    Ok(())
}

#[test]
fn v3_queue_upgrade_and_worker_pragmas_are_partition_specific() -> Result<()> {
    let dir = tempfile::tempdir()?;
    for (scope, synchronous) in [("device", 1), ("acct:reader", 2)] {
        let p = Partition::open(dir.path(), scope)?;
        p.db.execute_batch("DROP TABLE pending_book_purges; DROP TABLE pending_fts_index;")?;
        initialize(&p.db, scope)?;
        p.queue_deferred_fts("job")?;
        initialize(&p.db, scope)?;
        let attached = Partition::attach(dir.path(), scope)?;
        let worker = Partition::attach_worker(dir.path(), scope)?;
        for (connection, timeout) in [(&p, 8000), (&attached, 8000), (&worker, 0)] {
            assert_eq!(connection.pending_fts_count()?, 1);
            assert_eq!(
                connection.db.query_row(
                    "SELECT v FROM chapter_fts_config WHERE k='secure-delete'",
                    [],
                    |r| r.get::<_, i64>(0),
                )?,
                1
            );
            for (key, expected) in [
                ("user_version", 6),
                ("busy_timeout", timeout),
                ("synchronous", synchronous),
                ("foreign_keys", 1),
                ("secure_delete", 1),
            ] {
                let value: i64 = connection.db.pragma_query_value(None, key, |r| r.get(0))?;
                assert_eq!(value, expected, "{scope} {key}");
            }
        }
    }
    Ok(())
}
