use anyhow::Result;
use ps_db::{Partition, content, index_chapter, maintenance, record_intervals};
use serde_json::json;

#[test]
fn v3_upgrade_preserves_index_only_text_and_notes_across_reopen() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = rusqlite::Connection::open(root.path().join("library.sqlite"))?;
    db.execute_batch(
        &include_str!("../src/base.sql")
            .replace("@scope", "device")
            .replace("@in", "")
            .replace("@channel", ""),
    )?;
    db.execute_batch("ALTER TABLE local_books ADD COLUMN installed_revision INTEGER GENERATED ALWAYS AS (content_revision) VIRTUAL; ALTER TABLE local_books ADD COLUMN remote_revision INTEGER NOT NULL DEFAULT 0;")?;
    db.execute_batch(include_str!("../src/v3.sql"))?;
    db.execute_batch("PRAGMA user_version=3;
 CREATE VIRTUAL TABLE chapter_fts USING fts5(book_id UNINDEXED,ordinal UNINDEXED,paragraph UNINDEXED,body,tokenize='trigram');
 CREATE INDEX idx_chapter_fts_book_ordinal ON chapter_fts_content(c0,c1);
 CREATE TRIGGER drop_book_index AFTER DELETE ON local_books BEGIN DELETE FROM chapter_fts WHERE book_id=OLD.id; END;
 INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at) VALUES('b','local','b','Book','TXT',0);
 INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid) VALUES('a','b',0,'chapter','a',1);
 INSERT INTO chapter_fts VALUES('b',0,0,'第一段 needle'),('b',0,1,'第二段');
 INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16) VALUES('a','b',0,0,0,'第','说明',0,1);
 INSERT INTO marks(id,book_id,kind,note,updated_at) VALUES('m','b','note','keep',0);")?;
    drop(db);
    for pass in 0..2 {
        let mut p = Partition::open(root.path(), "device")?;
        assert_eq!(p.pending_fts_count()?, usize::from(pass == 0));
        let rows = |p: &Partition| {
            p.db.query_row(
                "SELECT (SELECT count(*) FROM fts_map),count(*) FROM chapter_fts",
                [],
                |r| Ok((r.get::<_, usize>(0)?, r.get::<_, usize>(1)?)),
            )
        };
        if pass == 0 {
            assert_eq!(rows(&p)?, (0, 0));
            assert_eq!(p.search(Some("b"), "needle")?[0].snippet, "第一段 needle");
            assert!(p.search(None, "needle")?.is_empty());
            assert_eq!(p.drain_pending_fts_chunk(1)?, (1, true));
            while p.drain_pending_fts_chunk(16)?.1 {}
        }
        assert_eq!(rows(&p)?, (2, 2));
        assert_eq!(p.pending_fts_count()?, 0);
        assert!(p.db.query_row("SELECT user_version=4 AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name IN ('chapter_fts_content','idx_chapter_fts_book_ordinal')) AND (SELECT body_text FROM epub_notes)='说明' AND (SELECT note FROM marks)='keep' FROM pragma_user_version",[],|r|r.get::<_,bool>(0))?);
        assert_eq!(p.search(None, "needle")?[0].snippet, "第一段 needle");
        assert_eq!(p.search(None, "段")?.len(), 2);
        maintenance::compact_partition(&p)?;
        assert!(p.db.query_row("SELECT paragraphs_blob IS NOT NULL AND paragraphs_json IS NULL AND html IS NULL AND html_blob IS NULL AND (SELECT auto_vacuum FROM pragma_auto_vacuum)=2 FROM spine_items",[],|r|r.get::<_,bool>(0))?);
        assert_eq!(
            content::read_chapter_content(&p.db, "a")?.paragraphs,
            ["第一段 needle", "第二段"]
        );
    }
    Ok(())
}

#[test]
fn midnight_retries_conserve_seconds_characters_and_next_segment() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    p.db.execute_batch("INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at) VALUES('b','local','b','Book','EPUB',0);
 INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid) VALUES('a','b',0,'chapter','a',1);")?;
    let lines = vec!["𠮷 abc".to_owned()];
    content::write_chapter_content(&p.db, "a", &lines, Some("<p>𠮷 abc</p>"))?;
    index_chapter(&p.db, "b", 0, &lines)?;
    assert_eq!(p.search(None, "𠮷")?[0].snippet, "𠮷 abc");
    assert_eq!(
        content::read_chapter_content(&p.db, "a")?.html.as_deref(),
        Some("<p>𠮷 abc</p>")
    );
    let input = json!({"elapsedSeconds":500,"intervals":[
 {"sessionId":"s","segmentIndex":0,"startedAtMs":57541000,"endedAtMs":57659000,"creditedSeconds":118,"utcOffsetMin":480,"localDay":"1970-01-01","timezoneId":"Asia/Shanghai","readChars":201},
 {"sessionId":"s","segmentIndex":1,"startedAtMs":57659000,"endedAtMs":57660000,"creditedSeconds":1,"utcOffsetMin":480,"localDay":"1970-01-02","readChars":1}]});
    for _ in 0..2 {
        assert!(record_intervals(&p.db, "b", &input, "pending")?);
    }
    assert_eq!(
        p.daily_reading_stats()?,
        [
            ("1970-01-01".into(), 59, "b".into()),
            ("1970-01-02".into(), 60, "b".into())
        ]
    );
    assert!(p.db.query_row(
        "SELECT count(*)=3 AND sum(read_chars)=202 FROM reading_sessions",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}
