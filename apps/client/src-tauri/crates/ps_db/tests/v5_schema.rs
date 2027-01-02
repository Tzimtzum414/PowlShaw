use anyhow::Result;
use ps_db::{Partition, clear_epub_semantics, initialize};
use rusqlite::Connection;
use std::path::Path;

fn check(db: &Connection, sql: &str) -> Result<()> {
    assert!(db.query_row(sql, [], |row| row.get::<_, bool>(0))?, "{sql}");
    Ok(())
}

fn assert_v5(db: &Connection) -> Result<()> {
    check(db, "SELECT user_version=6 FROM pragma_user_version")?;
    check(
        db,
        "SELECT count(*)=5 FROM pragma_table_list WHERE schema='main' AND strict=1 AND (
         (wr=1 AND name IN ('epub_links','epub_definitions','epub_index_entries')) OR
         (wr=0 AND name IN ('spine_image_slots','byos_sync_attempts')))",
    )?;
    for (table, ty, names) in [
        (
            "spine_image_slots",
            "TEXT",
            "semantic placement action confidence size_source vertical_align target_ref_id",
        ),
        (
            "spine_image_slots",
            "REAL",
            "display_width_em display_height_em",
        ),
        ("spine_image_slots", "INTEGER", "classifier_version"),
        (
            "epub_links",
            "INTEGER",
            "target_occurrence target_start_utf16 target_end_utf16 source_range_start source_range_end",
        ),
        (
            "epub_links",
            "TEXT",
            "printed_page_label preview_kind original_kind candidates_json",
        ),
        (
            "epub_definitions",
            "TEXT",
            "preview_kind printed_page_label image_alt image_caption candidates_json",
        ),
        ("epub_definitions", "INTEGER", "image_occurrence has_heimu"),
        (
            "epub_index_entries",
            "TEXT",
            "book_id entry_id term printed_label target_chapter_key context_excerpt",
        ),
        (
            "epub_index_entries",
            "INTEGER",
            "generation chapter_index target_chapter target_paragraph target_offset_utf16 target_occurrence source_start_utf16 source_end_utf16 is_range_end",
        ),
        (
            "byos_sync_attempts",
            "TEXT",
            "attempt_id destination_id provider trigger_kind outcome phase error_code",
        ),
        (
            "byos_sync_attempts",
            "INTEGER",
            "started_at finished_at http_status retryable upload_count download_count omitted_count",
        ),
    ] {
        for name in names.split_whitespace() {
            assert!(
                db.query_row(
                    "SELECT count(*)=1 FROM pragma_table_info(?) WHERE name=? AND type=?",
                    [table, name, ty],
                    |r| r.get::<_, bool>(0)
                )?,
                "{table}.{name} must be {ty}"
            );
        }
    }
    for (index, keys) in [
        (
            "epub_index_entries_chapter",
            "book_id,generation,chapter_index",
        ),
        ("epub_index_entries_term", "book_id,term"),
        (
            "byos_sync_attempts_destination",
            "destination_id,started_at DESC",
        ),
    ] {
        let actual: String = db.query_row(
            "SELECT group_concat(name || CASE WHEN [desc] THEN ' DESC' ELSE '' END, ',' ORDER BY seqno)
             FROM pragma_index_xinfo(?) WHERE key=1",
            [index],
            |r| r.get(0),
        )?;
        assert_eq!(actual, keys, "{index}");
    }
    check(
        db,
        "SELECT NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
    )
}

// Build the on-disk predecessor without invoking the current initializer.
fn populated_v4(dir: &Path) -> Result<Connection> {
    let db = Connection::open(dir.join("library.sqlite"))?;
    db.execute_batch(
        "PRAGMA foreign_keys=ON;
         CREATE TABLE partition_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),scope TEXT NOT NULL) STRICT;
         INSERT INTO partition_identity VALUES(1,'device');",
    )?;
    db.execute_batch(
        &include_str!("../src/base.sql")
            .replace("@scope", "device")
            .replace("@in", "")
            .replace("@channel", ""),
    )?;
    db.execute_batch(
        "ALTER TABLE local_books ADD COLUMN installed_revision INTEGER GENERATED ALWAYS AS (content_revision) VIRTUAL;
         ALTER TABLE local_books ADD COLUMN remote_revision INTEGER NOT NULL DEFAULT 0;",
    )?;
    db.execute_batch(include_str!("../src/v3.sql"))?;
    db.execute_batch(
        "ALTER TABLE epub_notes ADD COLUMN kind TEXT;
         ALTER TABLE epub_notes ADD COLUMN target_chapter INTEGER;
         ALTER TABLE epub_notes ADD COLUMN target_paragraph INTEGER;
         ALTER TABLE epub_notes ADD COLUMN unanchored INTEGER;
         CREATE VIRTUAL TABLE chapter_fts USING fts5(book_id UNINDEXED,ordinal UNINDEXED,paragraph UNINDEXED,body,tokenize='trigram');",
    )?;
    db.execute_batch(include_str!("../src/v4.sql"))?;
    db.execute_batch(
        "DROP TABLE old_fts;
         ALTER TABLE spine_items ADD COLUMN title_meta_json TEXT;
         ALTER TABLE local_books ADD COLUMN semantic_version INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE local_books ADD COLUMN semantic_generation INTEGER NOT NULL DEFAULT 0;",
    )?;
    db.execute_batch(include_str!("../src/semantics.sql"))?;
    db.execute_batch(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,semantic_version,semantic_generation)
         VALUES('b','local','b','Book','EPUB',0,1,7);
         INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid) VALUES('s','b',0,'chapter','c',1);
         INSERT INTO spine_images(spine_id,ordinal,href) VALUES('s',0,'img');
         INSERT INTO spine_image_slots(spine_id,occurrence,image_ordinal,paragraph_index,kind,alt)
         VALUES('s',0,0,1,'note-icon','icon');
         INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text)
         VALUES('b',7,'d','c','footnote','note');
         INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,ordinal,
                                channel,kind,definition_id,source_kind,label,target_document_key)
         VALUES('b',7,'l','s',0,1,0,'annotation','footnote','d','point','1','c');
         INSERT INTO fts_map VALUES(1,'s',0);
         INSERT INTO chapter_fts(rowid,body) VALUES(1,'needle');
         INSERT INTO pending_fts_index VALUES('b',0,3,9);
         PRAGMA user_version=4;",
    )?;
    Ok(db)
}

#[test]
fn fresh_partitions_reopen_without_a_writer_lock() -> Result<()> {
    let dir = tempfile::tempdir()?;
    for scope in ["device", "acct:test"] {
        let p = Partition::open(dir.path(), scope)?;
        assert_v5(&p.db)?;
        p.db.execute_batch("BEGIN IMMEDIATE")?;
        let reader = Partition::open(dir.path(), scope)?;
        assert_eq!(reader.db.total_changes(), 0);
        assert_v5(&reader.db)?;
        p.db.execute_batch("ROLLBACK")?;
    }
    Ok(())
}

#[test]
fn v4_upgrade_and_replay_preserve_rows_fts_and_new_values() -> Result<()> {
    let dir = tempfile::tempdir()?;
    drop(populated_v4(dir.path())?);
    let p = Partition::open_personal_for_startup(dir.path())?;
    assert_v5(&p.db)?;
    check(
        &p.db,
        "SELECT kind='note-icon' AND alt='icon' AND semantic IS NULL AND classifier_version=0
         AND (SELECT label='1' AND target_occurrence IS NULL FROM epub_links)
         AND (SELECT body_text='note' AND has_heimu=0 FROM epub_definitions)
         FROM spine_image_slots",
    )?;
    // Force a second migration pass with all columns and indexes already present.
    p.db.execute_batch(
        "UPDATE spine_image_slots SET classifier_version=1, display_width_em=1.25;
         UPDATE epub_links SET target_occurrence=2;
         UPDATE epub_definitions SET has_heimu=1;
         PRAGMA user_version=4;",
    )?;
    let schema: i64 =
        p.db.pragma_query_value(None, "schema_version", |r| r.get(0))?;
    drop(p);
    let p = Partition::open(dir.path(), "device")?;
    assert_v5(&p.db)?;
    assert_eq!(
        p.db.pragma_query_value(None, "schema_version", |r| r.get::<_, i64>(0))?,
        schema
    );
    check(
        &p.db,
        "SELECT semantic_version=1 AND semantic_generation=7
         AND (SELECT classifier_version=1 AND display_width_em=1.25 FROM spine_image_slots)
         AND (SELECT definition_id='d' AND target_occurrence=2 FROM epub_links)
         AND (SELECT has_heimu=1 FROM epub_definitions)
         AND (SELECT next_ordinal=3 AND next_paragraph=9 FROM pending_fts_index)
         AND (SELECT count(*)=1 FROM chapter_fts WHERE chapter_fts MATCH 'needle')
         FROM local_books",
    )?;
    for sql in [
        "UPDATE spine_image_slots SET kind='unknown'",
        "UPDATE spine_image_slots SET classifier_version=NULL",
        "UPDATE spine_image_slots SET display_width_em='wide'",
        "UPDATE epub_links SET channel='invalid'",
        "UPDATE epub_definitions SET has_heimu=NULL",
    ] {
        assert!(p.db.execute(sql, []).is_err(), "{sql}");
    }
    Ok(())
}

#[test]
fn failed_v5_validation_rolls_back_every_change_and_can_retry() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = populated_v4(dir.path())?;
    db.execute_batch(
        "ALTER TABLE spine_image_slots ADD COLUMN semantic TEXT;
         UPDATE spine_image_slots SET semantic='marker';
         INSERT INTO chapter_fts(chapter_fts,rank) VALUES('secure-delete',0);",
    )?;
    assert!(Partition::open(dir.path(), "device").is_err());
    check(
        &db,
        "SELECT user_version=4 AND (SELECT semantic='marker' FROM spine_image_slots)
         AND NOT EXISTS(SELECT 1 FROM pragma_table_info('spine_image_slots') WHERE name='placement')
         AND NOT EXISTS(SELECT 1 FROM pragma_table_info('epub_links') WHERE name='target_occurrence')
         AND NOT EXISTS(SELECT 1 FROM pragma_table_info('epub_definitions') WHERE name='has_heimu')
         AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE name IN ('epub_index_entries','byos_sync_attempts'))
         FROM pragma_user_version",
    )?;
    db.execute_batch("INSERT INTO chapter_fts(chapter_fts,rank) VALUES('secure-delete',1)")?;
    let p = Partition::open(dir.path(), "device")?;
    assert_v5(&p.db)?;
    check(&p.db, "SELECT semantic='marker' FROM spine_image_slots")
}

#[test]
fn incomplete_v5_repairs_missing_columns_and_indexes_but_rejects_newer_versions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    p.db.execute_batch(
        "ALTER TABLE epub_links DROP COLUMN source_range_end;
         ALTER TABLE spine_image_slots DROP COLUMN target_ref_id;
         ALTER TABLE epub_definitions DROP COLUMN image_alt;",
    )?;
    initialize(&p.db, "device")?;
    assert_v5(&p.db)?;
    p.db.execute_batch("DROP INDEX byos_sync_attempts_destination")?;
    initialize(&p.db, "device")?;
    assert_v5(&p.db)?;
    p.db.execute_batch("PRAGMA user_version=7")?;
    assert!(initialize(&p.db, "device").is_err());
    assert!(Partition::open(dir.path(), "device").is_err());
    check(&p.db, "SELECT user_version=7 FROM pragma_user_version")
}

#[test]
fn index_entries_follow_book_deletion_and_semantic_cleanup() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    p.db.execute_batch(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
         VALUES('a','local','a','A','EPUB',0),('b','local','b','B','EPUB',0);
         INSERT INTO epub_index_entries(book_id,generation,entry_id,chapter_index,term)
         VALUES('a',1,'e',0,'term'),('a',2,'e',0,'term'),('b',1,'e',0,'term');",
    )?;
    check(
        &p.db,
        "SELECT count(*)=3 FROM epub_index_entries
         WHERE source_start_utf16=0 AND source_end_utf16=0 AND is_range_end=0 AND printed_label IS NULL",
    )?;
    for sql in [
        "UPDATE epub_index_entries SET chapter_index='bad'",
        "UPDATE epub_index_entries SET term=NULL",
        "UPDATE epub_index_entries SET generation=1 WHERE book_id='a'",
        "UPDATE epub_index_entries SET book_id='missing' WHERE book_id='b'",
    ] {
        assert!(p.db.execute(sql, []).is_err(), "{sql}");
    }
    p.db.execute("DELETE FROM local_books WHERE id='a'", [])?;
    check(
        &p.db,
        "SELECT count(*)=1 AND min(book_id)='b' FROM epub_index_entries",
    )?;
    let tx = p.db.unchecked_transaction()?;
    clear_epub_semantics(&tx, "b")?;
    tx.commit()?;
    check(
        &p.db,
        "SELECT NOT EXISTS(SELECT 1 FROM epub_index_entries) AND EXISTS(SELECT 1 FROM local_books WHERE id='b')",
    )
}

#[test]
fn sync_attempts_have_strict_types_and_zero_counts() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    let insert = "INSERT INTO byos_sync_attempts(attempt_id,destination_id,provider,trigger_kind,started_at,outcome,phase)
                  VALUES('a','d','s3','manual',1,'pending','start')";
    p.db.execute(insert, [])?;
    check(
        &p.db,
        "SELECT retryable=0 AND upload_count=0 AND download_count=0 AND omitted_count=0
         AND finished_at IS NULL AND error_code IS NULL AND http_status IS NULL FROM byos_sync_attempts",
    )?;
    for sql in [
        insert,
        "UPDATE byos_sync_attempts SET http_status='bad'",
        "UPDATE byos_sync_attempts SET retryable=NULL",
        "UPDATE byos_sync_attempts SET destination_id=NULL",
    ] {
        assert!(p.db.execute(sql, []).is_err(), "{sql}");
    }
    Ok(())
}
