use anyhow::Result;
use ps_db::Partition;
use ps_sync_byos::{
    CompatibilityStatus, Journal, JournalIssue, MAX_SEGMENT, Operation, Segment, pack_segments,
    parse_segment_path, sort_segment_keys, valid_typography_v2,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};

fn put(id: &str, table: &str, row: Value) -> Operation {
    Operation {
        operation_id: id.into(),
        vault_id: "personal-backup".into(),
        scope_key: "device".into(),
        table: table.into(),
        generation: 1,
        base_revision: 0,
        op: "put".into(),
        row,
        writer: "remote".into(),
        parents: vec![],
    }
}

fn preference(id: &str, key: &str, data: Value) -> Operation {
    put(
        id,
        "preferences",
        json!({
            "scope_key":"device", "target_kind":"global", "target_id":"reader",
            "key": key, "value_json":data.to_string(), "revision":1
        }),
    )
}

fn count(db: &Connection, sql: &str) -> Result<usize> {
    Ok(db.query_row(sql, [], |r| r.get(0))?)
}

fn acknowledge(j: &Journal<'_>, db: &Connection, dest: &str, segment: &Segment) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    j.replay_in(&tx, &segment.path, &segment.bytes, Some(dest))?;
    tx.commit()?;
    Ok(())
}

#[test]
fn repair_recovers_only_affected_sources_and_preserves_history() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let p = Partition::open(temp.path(), "device")?;
    let db = &p.db;
    let journal = Journal::open(db)?;
    db.execute_batch(
        "INSERT INTO shelves(id,name,sort_order,created_at) VALUES('s','before',1,1);
        INSERT INTO marks(id,kind,note,updated_at) VALUES('m','note','unchanged',1);",
    )?;
    journal.capture_local()?;
    let old: String = db.query_row(
        "SELECT hash FROM journal_ops WHERE json_extract(data,'$.table')='shelves'",
        [],
        |r| r.get(0),
    )?;
    let first = Segment::new("writer", 1, 1, None, &journal.outgoing("a")?)?;
    acknowledge(&journal, db, "a", &first)?;
    db.execute_batch(
        "DROP TRIGGER journal_shelves_UPDATE;
        DROP TRIGGER journal_shelves_INSERT;
        CREATE TRIGGER journal_shelves_INSERT AFTER INSERT ON shelves BEGIN SELECT 1; END;
        UPDATE shelves SET name='during' WHERE id='s';
        DELETE FROM journal_schema;",
    )?;
    let reopened = Journal::open(db)?;
    assert_eq!(count(db, "SELECT count(*) FROM journal_capture")?, 1);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM journal_changes WHERE source='marks'"
        )?,
        0
    );
    assert_eq!(
        count(db, "SELECT count(*) FROM journal_schema WHERE version>=1")?,
        1
    );
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM byos_stream_checkpoint WHERE sequence=1"
        )?,
        1
    );
    reopened.capture_local()?;
    let changes = reopened.outgoing("a")?;
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].row["name"], "during");
    assert_eq!(changes[0].parents, [old]);
    assert_eq!(count(db, "SELECT count(*) FROM journal_ops")?, 3);
    db.execute_batch(
        "UPDATE shelves SET name='later';
        INSERT INTO shelves(id,name,sort_order,created_at) VALUES('t','after',2,1)",
    )?;
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM journal_changes WHERE source='shelves'"
        )?,
        2
    );
    let schema = count(db, "PRAGMA schema_version")?;
    reopened.capture_local()?;
    reopened.capture_local()?;
    assert_eq!(count(db, "PRAGMA schema_version")?, schema);
    assert_eq!(count(db, "SELECT count(*) FROM journal_ops")?, 5);
    Ok(())
}

#[test]
fn schema_upgrade_retries_recognized_records_and_rejects_downgrades() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    let db = &p.db;
    let j = Journal::open(db)?;
    j.capture_local()?;
    let op = preference(
        "old",
        "typography.v2",
        json!({"version":2,"font":{"visualScale":1.20}}),
    );
    db.execute(
        "INSERT INTO journal_compat_pending VALUES('remote','old',?1,?2,'unsupported_entity_version')",
        params![json!(["personal-backup","preferences","global","reader","typography.v2"]).to_string(),serde_json::to_string(&op)?],
    )?;
    db.execute("UPDATE journal_schema SET version=0", [])?;
    j.apply_cloud()?;
    assert_eq!(j.compatibility_status()?, CompatibilityStatus::Complete);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM preferences WHERE json_extract(value_json,'$.font.visualScale')=1.2"
        )?,
        1
    );
    db.execute_batch(
        "UPDATE journal_schema SET version=999; DROP TRIGGER journal_shelves_INSERT;",
    )?;
    let err = j.capture_local().unwrap_err();
    assert_eq!(
        err.downcast_ref::<JournalIssue>(),
        Some(&JournalIssue::UnsupportedEntityVersion)
    );
    assert_eq!(count(db, "SELECT version FROM journal_schema")?, 999);
    assert_eq!(count(db, "SELECT count(*) FROM journal_ops")?, 1);
    Ok(())
}

fn seed_mixed(db: &Connection) -> Result<()> {
    // Simulate an older mixed-scope database without weakening production constraints.
    db.execute_batch(
        "PRAGMA ignore_check_constraints=ON;
        INSERT INTO preferences(scope_key,target_kind,target_id,key,value_json) VALUES
        ('other','global','reader','theme','2'),
        ('other','global','reader','unrelated','3'),
        ('other','global','reader','typography.v2','{}');
        PRAGMA ignore_check_constraints=OFF;",
    )?;
    Ok(())
}

#[test]
fn device_scope_is_used_for_full_incremental_deferred_and_remote_changes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let src = Partition::open(&root.path().join("src"), "device")?;
    let dst = Partition::open(&root.path().join("dst"), "device")?;
    for p in [&src, &dst] {
        seed_mixed(&p.db)?;
    }
    src.db.execute_batch(
        "INSERT INTO preferences(target_kind,target_id,key,value_json)
        VALUES('global','reader','theme','1')",
    )?;
    let sender = Journal::open(&src.db)?;
    sender.capture_local()?;
    let receiver = Journal::open(&dst.db)?;
    receiver.capture_for(&["marks"])?;
    assert_eq!(
        count(
            &dst.db,
            "SELECT count(*) FROM journal_changes WHERE source='preferences'"
        )?,
        0
    );
    let mut previous = None;
    for seq in 1..=3 {
        if seq == 2 {
            src.db.execute_batch(
                "PRAGMA ignore_check_constraints=ON;
                UPDATE preferences SET value_json='7' WHERE scope_key='other';
                PRAGMA ignore_check_constraints=OFF;",
            )?;
            assert_eq!(count(&src.db, "SELECT count(*) FROM journal_changes")?, 0);
            src.db
                .execute_batch("UPDATE preferences SET value_json='4' WHERE scope_key='device'")?;
        }
        if seq == 3 {
            src.db
                .execute_batch("DELETE FROM preferences WHERE scope_key='device'")?;
        }
        sender.capture_local()?;
        let ops = sender.versions()?;
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].row["key"], "theme");
        let seg = Segment::new("s", 1, seq, previous.as_deref(), &ops)?;
        previous = Some(seg.digest());
        receiver.replay(&seg.path, &seg.bytes)?;
        receiver.apply_cloud()?;
        assert_eq!(
            count(
                &dst.db,
                "SELECT count(*) FROM preferences WHERE scope_key='other' AND key='theme' AND value_json='2'"
            )?,
            1
        );
        assert_eq!(
            count(
                &dst.db,
                "SELECT count(*) FROM preferences WHERE scope_key='device'"
            )?,
            usize::from(seq < 3)
        );
        if seq == 2 {
            assert_eq!(
                count(
                    &dst.db,
                    "SELECT count(*) FROM preferences WHERE scope_key='device' AND value_json='4'"
                )?,
                1
            );
        }
    }
    let op = preference(
        "scale",
        "typography.v2",
        json!({"version":2,"font":{"visualScale":1.15}}),
    );
    let seg = Segment::new("sparse", 1, 1, None, &[op])?;
    receiver.replay(&seg.path, &seg.bytes)?;
    receiver.apply_cloud()?;
    assert_eq!(
        count(
            &dst.db,
            "SELECT count(*) FROM preferences WHERE scope_key='device' AND json_extract(value_json,'$.font.visualScale')=1.15"
        )?,
        1
    );
    assert_eq!(
        count(
            &dst.db,
            "SELECT count(*) FROM preferences WHERE scope_key='other' AND value_json='{}'"
        )?,
        1
    );
    let account = Connection::open_in_memory()?;
    account.execute_batch("CREATE TABLE partition_identity(scope TEXT); INSERT INTO partition_identity VALUES('other')")?;
    assert!(Journal::open(&account).is_err());
    Ok(())
}

#[test]
fn portable_projection_keeps_integer_text_and_null_and_preserves_local_binary() -> Result<()> {
    let root = tempfile::tempdir()?;
    let a = Partition::open(&root.path().join("a"), "device")?;
    let b = Partition::open(&root.path().join("b"), "device")?;
    for p in [&a, &b] {
        p.db.execute_batch(
            "ALTER TABLE shelves ADD COLUMN thumbnail BLOB;
            ALTER TABLE shelves ADD COLUMN density REAL;
            ALTER TABLE shelves ADD COLUMN label TEXT;
            ALTER TABLE shelves ADD COLUMN optional INTEGER;",
        )?;
    }
    a.db.execute_batch(
        "INSERT INTO shelves(id,name,sort_order,created_at,thumbnail,density,label)
        VALUES('s','one',7,1,x'0011',1.25,'portable')",
    )?;
    let source = Journal::open(&a.db)?;
    let target = Journal::open(&b.db)?;
    let mut previous = None;
    for seq in 1..=2 {
        source.capture_local()?;
        let ops = source.versions()?;
        let row = &ops[0].row;
        assert!(row.get("thumbnail").is_none() && row.get("density").is_none());
        assert_eq!(row["sort_order"], 7);
        assert_eq!(row["label"], "portable");
        assert_eq!(row.get("optional"), Some(&Value::Null));
        let segment = Segment::new("writer", 1, seq, previous.as_deref(), &ops)?;
        previous = Some(segment.digest());
        target.replay(&segment.path, &segment.bytes)?;
        target.apply_cloud()?;
        if seq == 1 {
            b.db.execute_batch("UPDATE shelves SET thumbnail=x'22',density=2.5")?;
            a.db.execute_batch("UPDATE shelves SET name='two'")?;
        }
    }
    assert_eq!(
        count(
            &b.db,
            "SELECT count(*) FROM shelves WHERE name='two' AND thumbnail=x'22' AND density=2.5"
        )?,
        1
    );
    Ok(())
}

#[test]
fn future_typography_does_not_block_progress_or_leak_into_outgoing() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    let db = &p.db;
    let j = Journal::open(db)?;
    db.execute_batch(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
        VALUES('b','local','b','Sample','TXT',1)",
    )?;
    j.capture_local()?;
    let segment = Segment::new(
        "r",
        1,
        1,
        None,
        &[
            preference(
                "field",
                "typography.v2",
                json!({"version":2,"font":{"future":true}}),
            ),
            preference("version", "typography.v3", json!({"version":3})),
            preference("global", "typography.v1", json!({"future":true})),
            put(
                "progress",
                "reading_progress",
                json!({"book_id":"b","current_locator":"chapter","updated_at":2}),
            ),
        ],
    )?;
    j.replay(&segment.path, &segment.bytes)?;
    j.apply_cloud()?;
    j.replay(&segment.path, &segment.bytes)?;
    j.apply_cloud()?;
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM reading_progress WHERE current_locator='chapter'"
        )?,
        1
    );
    assert_eq!(count(db, "SELECT count(*) FROM preferences")?, 0);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM journal_compat_pending WHERE data IS NOT NULL AND reason='unsupported_entity_version'"
        )?,
        3
    );
    assert_eq!(
        j.compatibility_status()?,
        CompatibilityStatus::Partial {
            pending: 3,
            reason: JournalIssue::UnsupportedEntityVersion
        }
    );
    assert!(
        !j.outgoing("peer")?
            .iter()
            .any(|op| op.table == "preferences")
    );
    Ok(())
}

#[test]
fn sparse_local_retry_excludes_layout_and_custom_family_but_preserves_visual_scale() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    let db = &p.db;
    let j = Journal::open(db)?;
    db.execute(
        "INSERT INTO preferences(target_kind,target_id,key,value_json)
        VALUES('global','reader','typography.v2',?)",
        [json!({"version":2,"future":true}).to_string()],
    )?;
    j.capture_local()?;
    j.capture_local()?;
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM journal_compat_pending WHERE direction='local' AND data IS NULL"
        )?,
        1
    );
    for (scale, valid) in [(0.70, true), (1.50, true), (1.04, false), (1.55, false)] {
        assert_eq!(
            valid_typography_v2(&json!({"version":2,"font":{"visualScale":scale}})),
            valid
        );
    }
    let value = json!({"version":2,
        "font":{"size":80,"family":"b".repeat(32),"publisherMode":"body","visualScale":1.05},
        "paragraph":{"lineHeight":2.1},"layout":{"columns":"double","maxLineWidth":90},
        "navigation":{"turnMode":"cover"}});
    assert!(!valid_typography_v2(&value));
    db.execute("UPDATE preferences SET value_json=?", [value.to_string()])?;
    db.execute("INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book','b','fontSize','20')",[])?;
    j.capture_local()?;
    assert_eq!(j.compatibility_status()?, CompatibilityStatus::Complete);
    let ops = j.outgoing("peer")?;
    assert_eq!(ops.len(), 1);
    let portable: Value = serde_json::from_str(ops[0].row["value_json"].as_str().unwrap())?;
    assert_eq!(
        portable,
        json!({"version":2,"font":{"publisherMode":"smart","visualScale":1.05},"paragraph":{"lineHeight":2.1}})
    );
    Ok(())
}

fn note(id: &str, size: usize) -> Operation {
    put(
        id,
        "marks",
        json!({"id":id,"kind":"note","owned":1,"updated_at":1,"note":"x".repeat(size)}),
    )
}

#[test]
fn packing_counts_exact_framing_and_enforces_numeric_chain_order() -> Result<()> {
    let ops = [note("one", 140_000), note("two", 140_000)];
    let parts = pack_segments("writer", 1, 1, None, &ops)?;
    assert_eq!(parts.len(), 2);
    assert!(parts.iter().all(|s| s.bytes.len() <= MAX_SEGMENT));
    let db = Connection::open_in_memory()?;
    let j = Journal::open(&db)?;
    let gap = j.replay(&parts[1].path, &parts[1].bytes).unwrap_err();
    assert_eq!(
        gap.downcast_ref::<JournalIssue>(),
        Some(&JournalIssue::JournalGap)
    );
    for seg in &parts {
        j.replay(&seg.path, &seg.bytes)?;
    }
    assert_eq!(j.versions()?.len(), 2);
    let digest = parts[0].digest();
    let tenth = Segment::new("writer", 1, 10, Some(&digest), &ops[..1])?;
    let mut keys = vec![tenth.path, parts[1].path.clone(), parts[0].path.clone()];
    sort_segment_keys(&mut keys)?;
    assert_eq!(
        keys.iter()
            .map(|k| parse_segment_path(k).unwrap().2)
            .collect::<Vec<_>>(),
        [1, 2, 10]
    );
    assert!(Segment::new("writer", 1, 1, Some(&digest), &ops[..1]).is_err());
    assert!(Segment::new("writer", 1, 2, None, &ops[..1]).is_err());
    assert!(parse_segment_path("vault/journals/w/1-1-bad.ndjson").is_err());
    let tiny = Segment::new("w", 1, 2, Some(&digest), &[note("n", 0)])?;
    let room = MAX_SEGMENT - tiny.bytes.len();
    let exact = pack_segments("w", 1, 2, Some(&digest), &[note("n", room)])?;
    assert_eq!(exact[0].bytes.len(), MAX_SEGMENT);
    let too_large = pack_segments("w", 1, 2, Some(&digest), &[note("n", room + 1)]).unwrap_err();
    assert_eq!(too_large.to_string(), "operation_too_large");
    let many = (0..101)
        .map(|i| note(&format!("m{i}"), 1))
        .collect::<Vec<_>>();
    let pages = pack_segments("w", 1, 1, None, &many)?;
    assert_eq!(pages.len(), 2);
    assert_eq!(pages[0].bytes.iter().filter(|b| **b == b'\n').count(), 100);
    Ok(())
}

#[test]
fn destination_receipts_are_independent_across_pages_and_reopen() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = Partition::open(root.path(), "device")?;
    let db = &p.db;
    for id in ["a", "b"] {
        db.execute(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES(?,'note',?,1)",
            params![id, "x".repeat(140_000)],
        )?;
    }
    let j = Journal::open(db)?;
    j.capture_local()?;
    assert_eq!(j.queued()?, 2);
    let mut previous = None;
    let mut pages = Vec::new();
    for seq in 1..=2 {
        let ops = j.outgoing_for("first", 0, &["marks"])?;
        assert_eq!(ops.len(), 1);
        let page = Segment::new("writer", 2, seq, previous.as_deref(), &ops)?;
        acknowledge(&j, db, "first", &page)?;
        previous = Some(page.digest());
        pages.push(page);
    }
    let j = Journal::open(db)?;
    assert_eq!(j.queued()?, 0);
    assert_eq!(j.queued_for("first")?, 0);
    assert_eq!(j.queued_for("second")?, 2);
    assert!(!j.outgoing("second")?.is_empty());
    for page in &pages {
        acknowledge(&j, db, "second", page)?;
    }
    acknowledge(&j, db, "second", &pages[0])?;
    assert_eq!(j.queued_for("second")?, 0);
    assert_eq!(
        count(
            db,
            "SELECT count(*) FROM byos_stream_checkpoint WHERE stream_id='writer' AND epoch=2 AND sequence=2"
        )?,
        2
    );
    let collision = Segment::new("writer", 2, 1, None, &[note("other", 1)])?;
    let err = acknowledge(&j, db, "second", &collision).unwrap_err();
    assert_eq!(err.to_string(), "journal_collision");
    assert_eq!(count(db, "SELECT count(*) FROM journal_ops")?, 2);
    Ok(())
}
