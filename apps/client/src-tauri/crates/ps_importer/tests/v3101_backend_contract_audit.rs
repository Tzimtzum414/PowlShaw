//! Cross-pool reader contract checks. Exercise the database and importer through their public APIs.
use anyhow::Result;
use ps_db::{
    DefinitionRange, DefinitionRangeRow, Partition, ReaderTocNode, ReaderTocTarget,
    definition_ranges_for_chapter, definition_ranges_for_definition, insert_definition_ranges,
    read_reader_catalog, write_reader_catalog,
};
use ps_importer::{EPUB_CLASSIFIER_VERSION, EPUB_CONTENT_VERSION, EPUB_SEMANTIC_VERSION};
use rusqlite::Connection;
use serde_json::{Value, json};

const SEMANTICS_TS: &str =
    include_str!("../../../../../../packages/contracts/src/reader/annotation-semantics.ts");

fn reader_version(name: &str) -> i64 {
    let declaration = regex::Regex::new(&format!(
        r"(?m)^\s*export\s+const\s+{name}\s*(?::\s*number\s*)?=\s*([0-9]+)\s*(?:as\s+const\s*)?;?\s*$"
    ))
    .unwrap();
    let captures = declaration
        .captures(SEMANTICS_TS)
        .unwrap_or_else(|| panic!("missing numeric TypeScript export {name}"));
    captures[1].parse().unwrap()
}

#[test]
fn parser_versions_match_the_frozen_typescript_contract() {
    for (name, rust, expected) in [
        ("READER_CONTENT_VERSION", EPUB_CONTENT_VERSION, 5),
        ("READER_SEMANTIC_VERSION", EPUB_SEMANTIC_VERSION, 4),
        ("READER_CLASSIFIER_VERSION", EPUB_CLASSIFIER_VERSION, 3),
    ] {
        assert_eq!(rust, expected, "{name} in the importer");
        assert_eq!(reader_version(name), rust, "{name} in the reader");
    }
    assert_eq!(reader_version("READER_CATALOG_VERSION"), 1);
}

fn assert_v6(db: &Connection) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    assert_eq!(version, 6);
    for table in [
        "reader_toc_nodes",
        "reader_catalog_state",
        "epub_definition_ranges",
    ] {
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [table],
            |row| row.get(0),
        )?;
        assert!(exists, "missing v6 table {table}");
    }
    Ok(())
}

fn seed_legacy_definition(db: &Connection) -> Result<()> {
    db.execute_batch(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,
                                 semantic_version,semantic_generation)
         VALUES('book','local','legacy','Legacy','epub',0,3,7);
         INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,
                                      body_text,target_chapter_key,target_chapter,
                                      target_paragraph,target_offset_utf16)
         VALUES('book',7,'note','notes.xhtml','footnote','Legacy note','notes',1,2,3);",
    )?;
    Ok(())
}

#[test]
fn upgrading_v5_keeps_v3_point_definitions_visible() -> Result<()> {
    let root = tempfile::tempdir()?;
    {
        let partition = Partition::open(root.path(), "device")?;
        assert_v6(&partition.db)?;
        // Recreate the pre-v6 schema with a real legacy definition, not an empty database.
        partition.db.execute_batch(
            "DROP TABLE reader_catalog_state;
             DROP TABLE reader_toc_nodes;
             DROP TABLE epub_definition_ranges;
             PRAGMA user_version=5;",
        )?;
        seed_legacy_definition(&partition.db)?;
    }
    // The second open also exercises the current-schema path.
    for _ in 0..2 {
        let partition = Partition::open(root.path(), "device")?;
        let db = &partition.db;
        assert_v6(db)?;
        let preserved: bool = db.query_row(
            "SELECT b.semantic_version=3 AND d.body_text='Legacy note'
                    AND d.target_paragraph=2 AND d.target_offset_utf16=3
             FROM local_books b JOIN epub_definitions d
               ON b.id=d.book_id AND b.semantic_generation=d.generation
             WHERE b.id='book' AND d.definition_id='note'",
            [],
            |row| row.get(0),
        )?;
        assert!(preserved);
        let ranges = definition_ranges_for_definition(db, "book", 7, "note")?;
        assert!(ranges.iter().all(|range| !range.hide_eligible));
    }
    Ok(())
}

#[test]
fn catalog_round_trip_keeps_hierarchy_and_chapter_relative_target() -> Result<()> {
    let root = tempfile::tempdir()?;
    let partition = Partition::open(root.path(), "device")?;
    let db = &partition.db;
    seed_legacy_definition(db)?;
    let volume = ReaderTocNode {
        id: "part".into(),
        parent_id: None,
        order: 0,
        depth: 0,
        kind: "volume".into(),
        title: "Part".into(),
        title_source: "nav".into(),
        target: None,
        end_target: None,
        fragment: None,
        count_as_chapter: false,
        default_collapsed: true,
    };
    let chapter = ReaderTocNode {
        id: "child".into(),
        parent_id: Some(volume.id.clone()),
        order: 1,
        depth: 1,
        kind: "chapter".into(),
        title: "Chapter".into(),
        title_source: "heading".into(),
        target: Some(ReaderTocTarget {
            chapter_key: "main".into(),
            chapter_index: 2,
            paragraph_index: Some(3),
            start_utf16: Some(5),
        }),
        count_as_chapter: true,
        default_collapsed: false,
        ..volume.clone()
    };
    let generation = write_reader_catalog(db, "book", &[chapter, volume])?;
    let catalog = read_reader_catalog(db, "book")?.expect("written catalog");
    let wire = serde_json::to_value(catalog)?;
    assert_eq!(wire["version"], reader_version("READER_CATALOG_VERSION"));
    assert_eq!(wire["generation"], generation);
    assert_eq!(wire["chapterCount"], 1);
    let nodes = wire["nodes"].as_array().expect("catalog nodes");
    assert_eq!(nodes.len(), 2);
    assert_eq!(nodes[0]["id"], "part");
    assert_eq!(nodes[0].get("parentId"), Some(&Value::Null));
    assert_eq!(nodes[0]["defaultCollapsed"], true);
    assert_eq!(nodes[0]["countAsChapter"], false);
    let child = &nodes[1];
    assert_eq!(child["id"], "child");
    assert_eq!(child["parentId"], "part");
    assert_eq!(child["order"], 1);
    assert_eq!(child["depth"], 1);
    assert_eq!(child["kind"], "chapter");
    assert_eq!(child["title"], "Chapter");
    assert_eq!(child["titleSource"], "heading");
    assert_eq!(child["countAsChapter"], true);
    assert_eq!(child["defaultCollapsed"], false);
    let target = &child["target"];
    assert_eq!(target["chapterKey"], "main");
    assert_eq!(target["chapterIndex"], 2);
    assert_eq!(target["paragraphIndex"], 3);
    // The shared v1 target currently calls the offset startUtf16.
    let offset = target
        .get("offsetUtf16")
        .or_else(|| target.get("startUtf16"));
    assert_eq!(offset.and_then(Value::as_i64), Some(5));
    Ok(())
}

fn span(ordinal: i64, start: i64, end: i64) -> DefinitionRange {
    DefinitionRange {
        row: DefinitionRangeRow {
            book_id: "book".into(),
            generation: 7,
            definition_id: "note".into(),
            ordinal,
            chapter_key: "notes".into(),
            chapter_index: 1,
            start_paragraph_index: 2,
            start_utf16: start,
            end_paragraph_index: 2,
            end_utf16: end,
            evidence: "explicit_container".into(),
            hide_eligible: true,
        },
        confirmed: true,
        safe: true,
    }
}

// The application depends on ps_importer, so it cannot be a test dependency here.
// Run its actual range projection on the fixture rather than copying the version gate.
fn projected_ranges(db: &Connection) -> Result<Vec<Value>> {
    let source = include_str!("../../../src/reader/semantics.rs");
    let (_, declaration) = source
        .split_once("const DEFINITION_SQL:")
        .expect("reader definition query");
    let sql = declaration.split('"').nth(1).expect("reader SQL literal");
    let raw: Option<String> =
        db.query_row(sql, ("book", 7, "note"), |row| row.get("reader_ranges"))?;
    Ok(serde_json::from_str(raw.as_deref().unwrap_or("[]"))?)
}

#[test]
fn v3_cannot_hide_even_if_a_verified_range_survives_in_storage() -> Result<()> {
    let root = tempfile::tempdir()?;
    let partition = Partition::open(root.path(), "device")?;
    let db = &partition.db;
    seed_legacy_definition(db)?;
    db.execute_batch(
        "INSERT INTO spine_items(id,book_id,ordinal,kind,href,stable_chapter_key,fts_rowid)
         VALUES('spine','book',1,'chapter','notes.xhtml','notes',1);
         UPDATE local_books SET semantic_version=4 WHERE id='book';",
    )?;
    insert_definition_ranges(db, "book", 7, &[span(0, 3, 7)])?;
    // This is the strict TS element shape. Storage-only fields must not escape.
    assert_eq!(
        projected_ranges(db)?,
        vec![json!({
            "chapterKey": "notes", "chapterIndex": 1,
            "startParagraphIndex": 2, "startUtf16": 3,
            "endParagraphIndex": 2, "endUtf16": 7,
            "evidence": "explicit_container", "hideEligible": true
        })]
    );
    db.execute(
        "UPDATE local_books SET semantic_version=3 WHERE id='book'",
        [],
    )?;
    assert!(definition_ranges_for_definition(db, "book", 7, "note")?[0].hide_eligible);
    assert!(
        projected_ranges(db)?
            .iter()
            .all(|r| r["hideEligible"] == false)
    );
    Ok(())
}

#[test]
fn stored_ranges_use_camel_case_and_json_cannot_supply_trust() -> Result<()> {
    let root = tempfile::tempdir()?;
    let partition = Partition::open(root.path(), "device")?;
    let db = &partition.db;
    seed_legacy_definition(db)?;
    let verified = span(0, 3, 7);
    let mut encoded = serde_json::to_value(span(1, 7, 9))?;
    assert!(encoded.get("confirmed").is_none() && encoded.get("safe").is_none());
    encoded["confirmed"] = json!(true);
    encoded["safe"] = json!(true);
    let replayed: DefinitionRange = serde_json::from_value(encoded)?;
    assert!(!replayed.confirmed && !replayed.safe);
    assert_eq!(
        insert_definition_ranges(db, "book", 7, &[verified, replayed])?,
        2
    );

    let rows = definition_ranges_for_definition(db, "book", 7, "note")?;
    assert_eq!(rows.len(), 2);
    assert_eq!(rows, definition_ranges_for_chapter(db, "book", 7, 1)?);
    assert!(definition_ranges_for_chapter(db, "book", 8, 1)?.is_empty());
    let values = serde_json::to_value(&rows)?;
    let first = &values[0];
    for (key, expected) in [
        ("evidence", json!("explicit_container")),
        ("hideEligible", json!(true)),
        ("chapterKey", json!("notes")),
        ("chapterIndex", json!(1)),
        ("startParagraphIndex", json!(2)),
        ("startUtf16", json!(3)),
        ("endParagraphIndex", json!(2)),
        ("endUtf16", json!(7)),
    ] {
        assert_eq!(first.get(key), Some(&expected), "field {key}");
    }
    assert!(
        first
            .as_object()
            .unwrap()
            .keys()
            .all(|key| !key.contains('_'))
    );
    assert_eq!(values[1]["hideEligible"], false);
    Ok(())
}

#[test]
fn invalid_batches_do_not_leave_partial_ranges_or_change_previous_rows() -> Result<()> {
    let root = tempfile::tempdir()?;
    let partition = Partition::open(root.path(), "device")?;
    let db = &partition.db;
    seed_legacy_definition(db)?;
    let original = span(0, 0, 2);
    insert_definition_ranges(db, "book", 7, std::slice::from_ref(&original))?;
    let mut backwards = span(2, 4, 6);
    backwards.row.end_paragraph_index = 1;
    let mut wrong_generation = span(2, 4, 6);
    wrong_generation.row.generation += 1;
    let mut invalid_evidence = span(2, 4, 6);
    invalid_evidence.row.evidence = "unknown".into();
    for (reason, bad) in [
        ("negative offset", span(2, -1, 6)),
        ("empty", span(2, 4, 4)),
        ("reversed", span(2, 6, 4)),
        ("reversed paragraphs", backwards),
        ("different generation", wrong_generation),
        ("unknown evidence", invalid_evidence),
        ("duplicate ordinal", span(0, 4, 6)),
        ("overlap with stored definition", span(2, 1, 6)),
        ("overlap within batch", span(2, 3, 6)),
    ] {
        let result = insert_definition_ranges(db, "book", 7, &[span(1, 2, 4), bad]);
        assert!(result.is_err(), "accepted {reason}");
        let rows = definition_ranges_for_definition(db, "book", 7, "note")?;
        assert_eq!(
            rows.as_slice(),
            std::slice::from_ref(&original.row),
            "{reason}"
        );
    }
    Ok(())
}
