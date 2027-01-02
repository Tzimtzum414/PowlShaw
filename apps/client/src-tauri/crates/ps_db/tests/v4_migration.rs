use anyhow::Result;
use ps_db::Partition;
use rusqlite::Connection;
use std::time::{Duration, Instant};

#[test]
fn large_v3_upgrade_queues_only_readable_text_and_reopens_without_writes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = Connection::open(root.path().join("account.sqlite"))?;
    db.execute_batch(
        &include_str!("../src/base.sql")
            .replace("@scope", "acct:test")
            .replace("@in", "NOT")
            .replace("@channel", "CHECK(channel <> 'byos')"),
    )?;
    db.execute_batch("ALTER TABLE local_books ADD COLUMN installed_revision INTEGER GENERATED ALWAYS AS (content_revision) VIRTUAL;
                     ALTER TABLE local_books ADD COLUMN remote_revision INTEGER NOT NULL DEFAULT 0;")?;
    db.execute_batch(include_str!("../src/v3.sql"))?;
    db.execute_batch(r#"
        PRAGMA journal_mode=WAL;
        PRAGMA user_version=3;
        BEGIN;
        CREATE VIRTUAL TABLE chapter_fts USING fts5(book_id UNINDEXED,ordinal UNINDEXED,paragraph UNINDEXED,body,tokenize='trigram');
        CREATE INDEX idx_chapter_fts_book_ordinal ON chapter_fts_content(c0,c1);
        INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,enrolled)
        SELECT value,'reading_book',value,value,'EPUB',0,1 FROM json_each('["book","unindexed","empty","taken","purging","denied"]');
        WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<10000)
        INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
        SELECT 's'||n,'book',n,'chapter','c',n,'["needle one","second paragraph","third paragraph"]' FROM seq;
        INSERT INTO chapter_fts SELECT book_id,ordinal,0,'needle one' FROM spine_items;
        WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM seq WHERE n<15000)
        INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16)
        SELECT 's'||(n/2),'book',n/2,n%2,0,'note','text',0,1 FROM seq;
        INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
        SELECT id,id,0,'chapter','c',1,'["reading"]' FROM local_books WHERE id NOT IN ('book','empty');
        UPDATE local_books SET status='taken_down' WHERE id='taken';
        INSERT INTO pending_book_purges VALUES('purging','remove_entry',0);
        INSERT INTO denied_books(account_scope,book_ref,reason) VALUES('acct:test','denied','taken_down');
        INSERT INTO pending_fts_index VALUES('book',0,99,10),('purging',0,1,2);
        COMMIT;
    "#)?;
    drop(db);
    let start = Instant::now();
    let p = Partition::open(root.path(), "acct:test")?;
    let elapsed = start.elapsed();
    eprintln!("v3 upgrade (10001 chapters, 15001 notes): {elapsed:?}");
    assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
    assert_eq!(p.pending_fts_count()?, 2);
    assert!(p.db.query_row(
        "SELECT count(*)=2 AND NOT EXISTS(SELECT 1 FROM chapter_fts)
         AND NOT EXISTS(SELECT 1 FROM fts_map) AND (SELECT count(*) FROM epub_notes)=15001
         FROM pending_fts_index WHERE book_id IN ('book','unindexed') AND next_ordinal=0 AND next_paragraph=0",
        [], |r| r.get::<_,bool>(0))?);
    // Simulate the cleanup worker acknowledging the completed denial checkpoint.
    // A live denial deliberately requires another TRUNCATE on every open.
    p.clear_denied_book("denied")?;
    p.db.execute_batch("BEGIN IMMEDIATE")?;
    let start = Instant::now();
    let reopened = Partition::open(root.path(), "acct:test")?;
    let elapsed = start.elapsed();
    eprintln!("v5 reopen under a WAL writer: {elapsed:?}");
    assert_eq!(
        reopened
            .db
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?,
        6
    );
    assert!(elapsed < Duration::from_secs(1), "{elapsed:?}");
    assert_eq!(reopened.pending_fts_count()?, 2);
    assert_eq!(reopened.db.total_changes(), 0);
    Ok(())
}

#[test]
fn failed_upgrade_rolls_back_schema_text_and_queue_together() -> Result<()> {
    let root = tempfile::tempdir()?;
    let file = root.path().join("library.sqlite");
    let db = Connection::open(&file)?;
    db.execute_batch(
        &include_str!("../src/base.sql")
            .replace("@scope", "device")
            .replace("@in", "")
            .replace("@channel", ""),
    )?;
    db.execute_batch("ALTER TABLE local_books ADD COLUMN installed_revision INTEGER GENERATED ALWAYS AS (content_revision) VIRTUAL;
                     ALTER TABLE local_books ADD COLUMN remote_revision INTEGER NOT NULL DEFAULT 0;")?;
    db.execute_batch(include_str!("../src/v3.sql"))?;
    db.execute_batch("PRAGMA user_version=3;
        CREATE VIRTUAL TABLE chapter_fts USING fts5(book_id UNINDEXED,ordinal UNINDEXED,paragraph UNINDEXED,body,tokenize='trigram');
        INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at) VALUES('b','local','b','Book','TXT',0);
        INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid) VALUES('s','b',0,'chapter','a',1);
        INSERT INTO chapter_fts VALUES('b',0,0,'legacy text');
        INSERT INTO pending_fts_index VALUES('b',0,5,8);
        CREATE TRIGGER fail_queue BEFORE INSERT ON pending_fts_index BEGIN SELECT RAISE(ABORT,'test failure'); END;")?;
    assert!(Partition::open(root.path(), "device").is_err());
    assert!(db.query_row("SELECT user_version=3 AND (SELECT body FROM chapter_fts)='legacy text'
        AND (SELECT paragraphs_json IS NULL FROM spine_items)
        AND (SELECT next_paragraph FROM pending_fts_index)=8 AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='fts_map')
        FROM pragma_user_version",[],|r| r.get::<_,bool>(0))?);
    db.execute_batch("DROP TRIGGER fail_queue")?;
    let p = Partition::open(root.path(), "device")?;
    assert_eq!(p.pending_fts_count()?, 1);
    assert_eq!(p.search(Some("b"), "legacy")?.len(), 1);
    Ok(())
}

#[test]
fn device_startup_leaves_pending_files_to_the_purge_worker() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    let old = root.path().join("covers/old");
    std::fs::write(&old, b"old")?;
    p.db.execute("INSERT INTO pending_unlinks VALUES('b','covers/old')", [])?;
    drop(p);
    let p = Partition::open_personal_for_startup(root.path())?;
    assert!(old.exists());
    Partition::attach_worker(&p.dir, "device")?.finish_personal_unlinks()?;
    assert!(!old.exists());
    Ok(())
}

#[test]
fn empty_partition_stays_empty_and_rejects_wrong_identity_or_fts_settings() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "acct:test")?;
    assert_eq!(p.pending_fts_count()?, 0);
    assert!(Partition::open(root.path(), "acct:other").is_err());
    p.db.execute_batch("INSERT INTO chapter_fts(chapter_fts,rank) VALUES('secure-delete',0)")?;
    assert!(Partition::open(root.path(), "acct:test").is_err());
    Ok(())
}

#[test]
fn old_v4_adds_semantics_atomically_and_reopens_read_only() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    p.db.execute_batch("PRAGMA user_version=4;
 DROP TABLE epub_index_entries; DROP TABLE byos_sync_attempts;
 DROP TABLE epub_links; DROP TABLE epub_definitions;
 ALTER TABLE local_books DROP COLUMN semantic_generation;
 ALTER TABLE local_books DROP COLUMN semantic_version;
 ALTER TABLE spine_items DROP COLUMN title_meta_json;
 INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at) VALUES('a','local','a','Title','EPUB',0);
 INSERT INTO spine_items(id,book_id,ordinal,title,kind,href,fts_rowid) VALUES('s','a',0,'旧标题','chapter','s',1);
 INSERT INTO marks(id,book_id,kind,note,updated_at) VALUES('m','a','note','keep',0);
 INSERT INTO bookmarks VALUES('k','a',0,'s','A','excerpt',0);")?;
    ps_db::content::write_chapter_content(&p.db, "s", &["旧标题之后[黑幕]".into()], None)?;
    p.navigate("a", 0, 1)?;
    drop(p);
    let p = Partition::open(root.path(), "device")?;
    assert!(p.db.query_row(
        "SELECT user_version=6
         AND EXISTS(SELECT 1 FROM pragma_table_info('epub_links') WHERE name='target_occurrence')
         AND EXISTS(SELECT 1 FROM pragma_table_info('epub_definitions') WHERE name='has_heimu')
         FROM pragma_user_version",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    assert!(p.db.query_row("SELECT semantic_version=0 AND semantic_generation=0 AND (SELECT title='未命名章节 1' AND title_meta_json IS NULL FROM spine_items)
 AND (SELECT count(*) FROM epub_links)=0 AND (SELECT count(*) FROM epub_definitions)=0 AND (SELECT count(*) FROM marks)=1 AND (SELECT count(*) FROM bookmarks)=1 AND (SELECT count(*) FROM reading_progress)=1 FROM local_books",[],|r|r.get::<_,bool>(0))?);
    p.db.execute_batch("BEGIN IMMEDIATE")?;
    let reader = Partition::open(root.path(), "device")?;
    assert_eq!(reader.db.total_changes(), 0);
    p.db.execute_batch("ROLLBACK")?;
    Ok(())
}
