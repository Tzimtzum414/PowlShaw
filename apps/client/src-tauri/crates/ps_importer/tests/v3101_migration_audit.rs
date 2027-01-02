//! Cross-crate regression tests for databases created before the EPUB catalog.
use anyhow::Result;
use ps_db::{Partition, clear_epub_semantics, initialize};
use ps_importer::{EPUB_CONTENT_VERSION, EPUB_SEMANTIC_VERSION, EpubUpgrade, Mode, import};
use rusqlite::{Connection, ffi, params};
use std::{
    fs::File,
    io::{Cursor, Write},
    path::Path,
};
use zip::{ZipWriter, write::SimpleFileOptions};

fn version(db: &Connection) -> rusqlite::Result<i64> {
    db.pragma_query_value(None, "user_version", |row| row.get(0))
}

fn check_schema(db: &Connection) -> Result<()> {
    assert_eq!(version(db)?, 6);
    for table in [
        "reader_toc_nodes",
        "epub_definition_ranges",
        "reader_catalog_state",
    ] {
        assert!(db.query_row(
            "SELECT strict FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?",
            [table], |r| r.get::<_, bool>(0),
        )?, "{table}");
    }
    for (table, index, columns) in [
        (
            "reader_toc_nodes",
            "reader_toc_children",
            "book_id,generation,parent_id,ordinal",
        ),
        (
            "reader_toc_nodes",
            "reader_toc_target",
            "book_id,generation,chapter_index,paragraph_index",
        ),
        (
            "epub_definition_ranges",
            "epub_definition_ranges_chapter",
            "book_id,generation,chapter_index,start_paragraph",
        ),
    ] {
        let actual: String = db.query_row(
            "SELECT group_concat(name, ',') FROM (
               SELECT name FROM pragma_index_info(?2)
               WHERE EXISTS(SELECT 1 FROM pragma_index_list(?1) WHERE name=?2 AND partial=0)
               ORDER BY seqno)",
            [table, index],
            |r| r.get(0),
        )?;
        assert_eq!(actual, columns, "{index}");
    }
    Ok(())
}

fn seed_books(db: &Connection, kind: &str) -> Result<()> {
    db.execute(
        "INSERT INTO local_books(id,source_kind,remote_ref,stable_identity,title,format,created_at,
                                 semantic_version,semantic_generation)
         VALUES('a',?1,'ref-a','identity-a','First','EPUB',0,3,2),
               ('b',?1,'ref-b','identity-b','Second','EPUB',0,3,2)",
        [kind],
    )?;
    Ok(())
}

// Both books deliberately reuse all child IDs. Keep two generations during cleanup tests.
fn seed_generation(db: &Connection, book: &str, generation: i64) -> Result<()> {
    db.execute(
        "INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text)
         VALUES(?1,?2,'note','c.xhtml','footnote','note body')",
        params![book, generation],
    )?;
    db.execute(
        "INSERT INTO reader_toc_nodes(book_id,generation,node_id,ordinal,depth,title,title_source,
                                      role,chapter_key,chapter_index,count_as_chapter)
         VALUES(?1,?2,'node',0,0,'Chapter','nav','chapter','c.xhtml',0,1)",
        params![book, generation],
    )?;
    db.execute(
        "INSERT INTO epub_definition_ranges(book_id,generation,definition_id,ordinal,chapter_key,
             chapter_index,start_paragraph,start_utf16,end_paragraph,end_utf16,evidence)
         VALUES(?1,?2,'note',0,'c.xhtml',0,1,2,1,4,'explicit_container')",
        params![book, generation],
    )?;
    db.execute(
        "INSERT INTO reader_catalog_state(book_id,catalog_version,catalog_generation,node_count,chapter_count)
         VALUES(?1,1,?2,1,1) ON CONFLICT(book_id) DO UPDATE SET catalog_generation=excluded.catalog_generation",
        params![book,generation],
    )?;
    Ok(())
}

fn counts(db: &Connection, book: &str) -> rusqlite::Result<[i64; 3]> {
    db.query_row(
        "SELECT (SELECT count(*) FROM reader_toc_nodes WHERE book_id=?1),
                (SELECT count(*) FROM epub_definition_ranges WHERE book_id=?1),
                (SELECT count(*) FROM reader_catalog_state WHERE book_id=?1)",
        [book],
        |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?]),
    )
}

#[test]
fn fresh_database_and_populated_v5_reopen_at_six_without_losing_data() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("library.sqlite");
    let db = Connection::open(&path)?;
    assert_eq!(version(&db)?, 0);
    initialize(&db, "device")?;
    check_schema(&db)?;

    // v6 is additive. Remove its whole schema (including indexes), not just its stamp.
    db.execute_batch(
        "DROP TABLE epub_definition_ranges;
         DROP TABLE reader_toc_nodes;
         DROP TABLE reader_catalog_state;
         PRAGMA user_version=5;",
    )?;
    seed_books(&db, "local")?;
    db.execute_batch(
        "INSERT INTO epub_index_entries(book_id,generation,entry_id,chapter_index,term)
         VALUES('a',2,'old',0,'survivor');",
    )?;
    drop(db);
    let db = Connection::open(&path)?;
    assert_eq!(version(&db)?, 5);
    initialize(&db, "device")?;
    check_schema(&db)?;
    assert_eq!(counts(&db, "a")?, [0; 3]);
    seed_generation(&db, "a", 2)?;
    initialize(&db, "device")?;
    check_schema(&db)?;
    assert_eq!(counts(&db, "a")?, [1; 3]);
    assert!(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_books b JOIN epub_index_entries i
          ON b.id=i.book_id AND b.semantic_generation=i.generation
          WHERE b.id='a' AND b.semantic_version=3 AND i.term='survivor')",
        [],
        |r| r.get::<_, bool>(0),
    )?);
    db.execute_batch("DROP INDEX reader_toc_target")?;
    initialize(&db, "device")?;
    check_schema(&db)?;
    assert_eq!(counts(&db, "a")?, [1; 3]);
    Ok(())
}

#[test]
fn future_version_is_rejected_before_creating_any_tables() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Connection::open(dir.path().join("future.sqlite"))?;
    db.pragma_update(None, "user_version", 7)?;
    assert!(initialize(&db, "device").is_err());
    assert_eq!(version(&db)?, 7);
    assert_eq!(
        db.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r
            .get::<_, i64>(0))?,
        0
    );
    Ok(())
}

fn rejects(db: &Connection, sql: &str, code: i32) {
    match db.execute(sql, []) {
        Err(rusqlite::Error::SqliteFailure(e, _)) => assert_eq!(e.extended_code, code, "{sql}"),
        other => panic!("expected SQLite constraint {code} for {sql}, got {other:?}"),
    }
}

#[test]
fn every_v6_check_and_key_rejects_bad_rows() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    let db = &p.db;
    seed_books(db, "local")?;
    seed_generation(db, "a", 2)?;
    for (table, violations) in [
        (
            "reader_toc_nodes",
            &[
                "book_id=' '",
                "generation=-1",
                "node_id=' '",
                "parent_id=' ',depth=1",
                "parent_id=node_id,depth=1",
                "ordinal=-1",
                "depth=-1",
                "depth=1",
                "parent_id='other'",
                "title=' '",
                "title_source=' '",
                "role=' '",
                "chapter_key=' '",
                "chapter_key=NULL",
                "chapter_index=NULL",
                "chapter_key=NULL,chapter_index=NULL,paragraph_index=0",
                "chapter_key=NULL,chapter_index=NULL,offset_utf16=0",
                "chapter_index=-1",
                "paragraph_index=-1",
                "offset_utf16=-1",
                "count_as_chapter=2",
                "default_collapsed=-1",
            ][..],
        ),
        (
            "epub_definition_ranges",
            &[
                "book_id=' '",
                "generation=-1",
                "definition_id=' '",
                "ordinal=-1",
                "chapter_key=' '",
                "chapter_index=-1",
                "start_paragraph=-1",
                "start_utf16=-1",
                "end_paragraph=-1",
                "end_utf16=-1,end_paragraph=2",
                "evidence='unknown'",
                "hide_eligible=2",
                "end_paragraph=0",
                "end_utf16=2",
                "end_utf16=1",
            ][..],
        ),
        (
            "reader_catalog_state",
            &[
                "book_id=' '",
                "catalog_version=-1",
                "catalog_generation=-1",
                "node_count=-1",
                "chapter_count=-1",
                "chapter_count=2",
            ][..],
        ),
    ] {
        for set in violations {
            rejects(
                db,
                &format!("UPDATE {table} SET {set}"),
                ffi::SQLITE_CONSTRAINT_CHECK,
            );
        }
        rejects(
            db,
            &format!("UPDATE {table} SET book_id=x'00'"),
            ffi::SQLITE_CONSTRAINT_DATATYPE,
        );
        rejects(
            db,
            &format!("UPDATE {table} SET book_id=NULL"),
            ffi::SQLITE_CONSTRAINT_NOTNULL,
        );
    }
    rejects(
        db,
        "UPDATE reader_toc_nodes SET title=NULL",
        ffi::SQLITE_CONSTRAINT_NOTNULL,
    );
    rejects(
        db,
        "INSERT INTO reader_catalog_state SELECT * FROM reader_catalog_state",
        ffi::SQLITE_CONSTRAINT_PRIMARYKEY,
    );
    rejects(
        db,
        "INSERT INTO epub_definition_ranges SELECT * FROM epub_definition_ranges",
        ffi::SQLITE_CONSTRAINT_PRIMARYKEY,
    );
    for (id, ordinal, code) in [
        ("node", 1, ffi::SQLITE_CONSTRAINT_PRIMARYKEY),
        ("other", 0, ffi::SQLITE_CONSTRAINT_UNIQUE),
    ] {
        rejects(db, &format!(
            "INSERT INTO reader_toc_nodes(book_id,generation,node_id,ordinal,depth,title,title_source,role)
             VALUES('a',2,'{id}',{ordinal},0,'Second','nav','chapter')"), code);
    }
    // An offset may reset on a later paragraph. A zero-length definition is never valid.
    for evidence in ["reciprocal_anchor", "bounded_marker"] {
        assert_eq!(
            db.execute(
                "UPDATE epub_definition_ranges SET end_paragraph=2,end_utf16=0,evidence=?",
                [evidence],
            )?,
            1
        );
    }
    Ok(())
}

fn seed_pair(db: &Connection, kind: &str) -> Result<()> {
    seed_books(db, kind)?;
    for book in ["a", "b"] {
        seed_generation(db, book, 1)?;
        seed_generation(db, book, 2)?;
    }
    Ok(())
}

fn check_cleanup(db: &Connection, keep_book: bool) -> Result<()> {
    assert_eq!(counts(db, "a")?, [0; 3]);
    assert_eq!(counts(db, "b")?, [2, 2, 1]);
    assert_eq!(
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM local_books WHERE id='a')",
            [],
            |r| r.get::<_, bool>(0)
        )?,
        keep_book
    );
    assert!(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_books b JOIN reader_catalog_state c ON c.book_id=b.id
         WHERE b.id='b' AND b.semantic_version=3 AND b.semantic_generation=2 AND c.catalog_generation=2)",
        [], |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn semantic_clear_rolls_back_and_book_delete_clears_all_generations() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    seed_pair(&p.db, "local")?;
    let tx = p.db.transaction()?;
    clear_epub_semantics(&tx, "a")?;
    check_cleanup(&tx, true)?;
    assert_eq!(
        tx.query_row(
            "SELECT semantic_version FROM local_books WHERE id='a'",
            [],
            |r| r.get::<_, i64>(0)
        )?,
        0
    );
    tx.rollback()?;
    assert_eq!(counts(&p.db, "a")?, [2, 2, 1]);
    p.delete_book("a")?;
    check_cleanup(&p.db, false)
}

#[test]
fn early_v6_reopen_restores_cascades_and_keeps_live_generations() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    p.db.execute_batch(
        "DROP TABLE reader_toc_nodes;
         DROP TABLE epub_definition_ranges;
         DROP TABLE reader_catalog_state;",
    )?;
    let early_schema = include_str!("../../ps_db/src/v6.sql")
        .replace(" REFERENCES local_books(id) ON DELETE CASCADE", "");
    p.db.execute_batch(&early_schema)?;
    seed_pair(&p.db, "local")?;
    p.db.execute("DELETE FROM local_books WHERE id='a'", [])?;
    assert_eq!(counts(&p.db, "a")?, [2, 2, 1]);
    drop(p);

    let p = Partition::open(dir.path(), "device")?;
    check_schema(&p.db)?;
    check_cleanup(&p.db, false)?;
    p.db.execute("DELETE FROM local_books WHERE id='b'", [])?;
    assert_eq!(counts(&p.db, "b")?, [0; 3]);
    Ok(())
}

#[test]
fn raw_book_deletion_cannot_leave_orphan_rows() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    seed_pair(&p.db, "local")?;
    assert_eq!(p.db.execute("DELETE FROM local_books WHERE id='a'", [])?, 1);
    check_cleanup(&p.db, false)
}

#[test]
fn takedown_resolves_remote_ref_and_purges_only_that_book() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "acct:audit")?;
    seed_pair(&p.db, "reading_book")?;
    p.purge_taken_down_book("ref-a")?;
    check_cleanup(&p.db, false)
}

#[test]
fn old_generations_are_pruned_per_book_and_per_domain() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    seed_pair(&p.db, "local")?;
    let tx = p.db.unchecked_transaction()?;
    let current = ps_db::read_reader_catalog(&tx, "a")?.expect("seeded catalog");
    assert_eq!(current.generation, 2);
    assert_eq!(current.nodes.len(), 1);
    let active = ps_db::definition_ranges_for_definition(&tx, "a", 2, "note")?;
    assert_eq!(active.len(), 1);
    assert_eq!((active[0].book_id.as_str(), active[0].generation), ("a", 2));
    assert_eq!(ps_db::prune_reader_catalog(&tx, "a")?, 1);
    assert_eq!(counts(&tx, "a")?, [1, 2, 1]);
    assert_eq!(ps_db::clear_definition_ranges(&tx, "a", 1)?, 1);
    assert_eq!(ps_db::clear_definition_ranges(&tx, "a", 1)?, 0);
    assert_eq!(counts(&tx, "a")?, [1; 3]);
    assert_eq!(counts(&tx, "b")?, [2, 2, 1]);
    assert!(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM reader_catalog_state c
         JOIN reader_toc_nodes n ON n.book_id=c.book_id AND n.generation=c.catalog_generation
         JOIN epub_definition_ranges d ON d.book_id=c.book_id
         WHERE c.book_id='a' AND n.generation=2 AND d.generation=2)",
        [],
        |r| r.get::<_, bool>(0),
    )?);
    tx.commit()?;
    Ok(())
}

fn write_epub(path: &Path) -> Result<()> {
    let mut zip = ZipWriter::new(File::create(path)?);
    for (name, body) in [
        (
            "book.opf",
            r#"<package><manifest>
            <item id="c" href="c.xhtml" media-type="application/xhtml+xml"/>
            <item id="pic" href="pic.png" media-type="image/png"/>
            <item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
            </manifest><spine><itemref idref="c"/></spine></package>"#,
        ),
        (
            "nav.xhtml",
            r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
            <nav epub:type="toc"><ol><li><a href="c.xhtml">First chapter</a></li></ol></nav>
            </body></html>"#,
        ),
        (
            "c.xhtml",
            r##"<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
            <h1>First chapter</h1><p>Opening text 𠮷 <a id="ref" role="doc-noteref" epub:type="noteref" href="#n1">[1]</a> end.</p>
            <p><img src="pic.png" alt="Illustration"/></p>
            <aside id="n1" epub:type="footnote" role="doc-footnote"><p>Note body <a epub:type="backlink" href="#ref">back</a></p></aside>
            </body></html>"##,
        ),
    ] {
        zip.start_file(name, SimpleFileOptions::default())?;
        zip.write_all(body.as_bytes())?;
    }
    let mut png = Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(64, 48, image::Rgba([48, 96, 144, 255]))
        .write_to(&mut png, image::ImageFormat::Png)?;
    zip.start_file("pic.png", SimpleFileOptions::default())?;
    zip.write_all(png.get_ref())?;
    zip.finish()?;
    Ok(())
}

fn generations(db: &Connection, book: &str) -> rusqlite::Result<(i64, i64)> {
    db.query_row(
        "SELECT b.semantic_generation,c.catalog_generation FROM local_books b
         JOIN reader_catalog_state c ON c.book_id=b.id WHERE b.id=?",
        [book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
}

fn check_publication(db: &Connection, book: &str) -> Result<()> {
    assert!(!EpubUpgrade::needed(db, book)?);
    let (semantic, catalog) = generations(db, book)?;
    assert!(semantic > 0 && catalog > 0);
    let [nodes, ranges, states] = counts(db, book)?;
    assert!(
        nodes > 0 && ranges > 0 && states == 1,
        "incomplete EPUB catalog or footnote"
    );
    assert!(db.query_row(
        "SELECT c.catalog_version>0 AND c.node_count=?2 AND b.semantic_version=?3
          AND NOT EXISTS(SELECT 1 FROM reader_toc_nodes n WHERE n.book_id=b.id
                         AND n.generation<>c.catalog_generation)
          AND NOT EXISTS(SELECT 1 FROM epub_definition_ranges r LEFT JOIN epub_definitions d
              ON d.book_id=r.book_id AND d.generation=r.generation AND d.definition_id=r.definition_id
              WHERE r.book_id=b.id AND (r.generation<>b.semantic_generation OR d.definition_id IS NULL))
          AND EXISTS(SELECT 1 FROM epub_links WHERE book_id=b.id AND channel='annotation')
          AND NOT EXISTS(SELECT 1 FROM epub_links l WHERE l.book_id=b.id
              AND (l.generation<>b.semantic_generation OR l.target_start_utf16 IS NOT l.target_offset_utf16
                   OR l.target_end_utf16 IS NOT l.target_offset_utf16))
         FROM local_books b JOIN reader_catalog_state c ON c.book_id=b.id WHERE b.id=?1",
        params![book, nodes, EPUB_SEMANTIC_VERSION], |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn same_digest_repairs_legacy_titles_catalog_and_v4_notes_once() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let path = dir.path().join("legacy.epub");
    write_epub(&path)?;
    let id = import(&mut p, &path, Mode::Link)?;
    let (old_semantic, _) = generations(&p.db, &id)?;
    assert_eq!(EPUB_SEMANTIC_VERSION, 4);
    p.db.execute_batch(
        "UPDATE local_books SET semantic_version=3;
         UPDATE spine_items SET title='obsolete',title_meta_json=NULL;
         DELETE FROM reader_toc_nodes;
         DELETE FROM reader_catalog_state;",
    )?;
    assert!(EpubUpgrade::needed(&p.db, &id)?);
    assert_eq!(import(&mut p, &path, Mode::Link)?, id);
    check_publication(&p.db, &id)?;
    assert!(p.db.query_row(
        "SELECT title='First chapter' AND json_extract(title_meta_json,'$.navigationTitle')=title
         AND content_version=?2 FROM spine_items WHERE book_id=?1 AND ordinal=0",
        params![id, EPUB_CONTENT_VERSION],
        |r| r.get::<_, bool>(0),
    )?);
    let repaired = generations(&p.db, &id)?;
    assert!(repaired.0 > old_semantic);
    assert_eq!(import(&mut p, &path, Mode::Link)?, id);
    assert_eq!(generations(&p.db, &id)?, repaired);
    Ok(())
}

#[test]
fn catalog_only_repair_preserves_layout_classifier_and_fts() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let path = dir.path().join("catalog.epub");
    write_epub(&path)?;
    let id = import(&mut p, &path, Mode::Link)?;
    check_publication(&p.db, &id)?;
    let (old_semantic, old_catalog) = generations(&p.db, &id)?;
    assert!(p.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM spine_image_slots WHERE classifier_version=?)",
        [ps_importer::EPUB_CLASSIFIER_VERSION],
        |r| r.get::<_, bool>(0),
    )?);
    // Trap writes even if the resulting bytes or queue row would compare equal.
    p.db.execute_batch(
        "UPDATE reader_catalog_state SET catalog_version=0;
         CREATE TEMP TRIGGER no_semantic_write BEFORE UPDATE OF semantic_generation,semantic_version ON local_books
             BEGIN SELECT RAISE(ABORT,'semantic rewrite'); END;
         CREATE TEMP TRIGGER no_new_ranges BEFORE INSERT ON epub_definition_ranges
             BEGIN SELECT RAISE(ABORT,'range rewrite'); END;
         CREATE TEMP TRIGGER no_new_links BEFORE INSERT ON epub_links
             BEGIN SELECT RAISE(ABORT,'link rewrite'); END;
         CREATE TEMP TRIGGER no_reflow BEFORE UPDATE OF paragraphs_json,html,paragraphs_blob,html_blob,
             content_codec,content_revision,content_digest,content_version ON spine_items
             BEGIN SELECT RAISE(ABORT,'content rewrite'); END;
         CREATE TEMP TRIGGER no_requeue BEFORE INSERT ON pending_fts_index
             BEGIN SELECT RAISE(ABORT,'FTS requeue'); END;
         CREATE TEMP TRIGGER no_restart BEFORE UPDATE ON pending_fts_index
             BEGIN SELECT RAISE(ABORT,'FTS restart'); END;
         CREATE TEMP TRIGGER no_unindex BEFORE DELETE ON fts_map
             BEGIN SELECT RAISE(ABORT,'FTS removal'); END;
         CREATE TEMP TRIGGER no_restyle BEFORE INSERT ON publisher_chapters
             BEGIN SELECT RAISE(ABORT,'style rewrite'); END;
         CREATE TEMP TRIGGER no_reclassify BEFORE INSERT ON spine_image_slots
             BEGIN SELECT RAISE(ABORT,'image classification'); END;
         CREATE TEMP TRIGGER no_reclassify_update BEFORE UPDATE OF classifier_version ON spine_image_slots
             BEGIN SELECT RAISE(ABORT,'image classification'); END;",
    )?;
    assert!(EpubUpgrade::needed(&p.db, &id)?);
    assert_eq!(import(&mut p, &path, Mode::Link)?, id);
    check_publication(&p.db, &id)?;
    assert!(generations(&p.db, &id)?.1 > old_catalog);
    assert_eq!(generations(&p.db, &id)?.0, old_semantic);
    p.db.execute(
        "UPDATE spine_items SET title='obsolete',title_meta_json=NULL WHERE book_id=? AND ordinal=0",
        [&id],
    )?;
    assert!(EpubUpgrade::needed(&p.db, &id)?);
    assert_eq!(import(&mut p, &path, Mode::Link)?, id);
    check_publication(&p.db, &id)?;
    assert_eq!(generations(&p.db, &id)?.0, old_semantic);
    assert!(p.db.query_row(
        "SELECT title='First chapter' AND json_extract(title_meta_json,'$.navigationTitle')=title
         FROM spine_items WHERE book_id=? AND ordinal=0",
        [&id],
        |r| r.get::<_, bool>(0),
    )?);
    assert!(p.db.query_row(
        "SELECT json_extract(manifest,'$._inline')=?2 AND json_extract(manifest,'$._classifier')=?3
         FROM publisher_books WHERE book_id=?1",
        params![
            id,
            EPUB_CONTENT_VERSION,
            ps_importer::EPUB_CLASSIFIER_VERSION
        ],
        |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn non_point_link_targets_abort_the_entire_generation_switch() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let path = dir.path().join("points.epub");
    write_epub(&path)?;
    let id = import(&mut p, &path, Mode::Link)?;
    let before = generations(&p.db, &id)?;
    let rows = counts(&p.db, &id)?;
    p.db.execute("UPDATE local_books SET semantic_version=3", [])?;
    for column in ["target_start_utf16", "target_end_utf16"] {
        p.db.execute_batch(&format!(
            "CREATE TEMP TRIGGER damage_point AFTER UPDATE OF semantic_generation ON local_books
             BEGIN UPDATE epub_links SET {column}=coalesce(target_offset_utf16,0)+1
             WHERE book_id=NEW.id AND generation=NEW.semantic_generation; END;"
        ))?;
        let error = import(&mut p, &path, Mode::Link).unwrap_err();
        assert!(
            format!("{error:#}").contains("invalid EPUB reference mapping"),
            "{error:#}"
        );
        assert_eq!(generations(&p.db, &id)?, before);
        assert_eq!(counts(&p.db, &id)?, rows);
        p.db.execute_batch("DROP TRIGGER damage_point")?;
    }
    assert_eq!(import(&mut p, &path, Mode::Link)?, id);
    check_publication(&p.db, &id)?;
    assert!(generations(&p.db, &id)?.0 > before.0);
    Ok(())
}
