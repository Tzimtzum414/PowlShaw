use anyhow::Result;
use ps_sync_byos::extensions::{
    ExtensionBundle, ExtensionPolicy, apply_extensions, ensure_schema, export_extensions,
    journal::*, translation::*,
};
use rusqlite::{Connection, params};

const STREAM: ExtensionStream = ExtensionStream::Translation;
const WRITER: &str = "writer";
const ROOT: &str = "account-a-root-one";

fn profile() -> PortableTranslationProfileV1 {
    PortableTranslationProfileV1 {
        id: "demo".into(),
        name: "Example".into(),
        protocol: "openai".into(),
        preset_id: None,
        base_url: "https://example.invalid/v1".into(),
        model: "model".into(),
        system_prompt: String::new(),
        temperature: 0.3,
        concurrency: 2,
        target_language: "zh".into(),
        enabled: true,
        allow_local: false,
        proxy: PortableProxyPreference::System,
    }
}

fn book(mode: &str) -> PortableBookTranslationV1 {
    PortableBookTranslationV1 {
        book_id: "book".into(),
        mode: mode.into(),
        profile_id: None,
        target_language: None,
    }
}

fn seed(db: &Connection) -> Result<()> {
    apply_extensions(
        db,
        ExtensionBundle {
            profiles: vec![profile()],
            books: vec![book("bilingual")],
            ..Default::default()
        },
        ExtensionPolicy::default(),
    )?;
    Ok(())
}

fn books_only() -> ExtensionPolicy {
    ExtensionPolicy {
        translation_profiles: false,
        ..Default::default()
    }
}

fn next(db: &Connection, destination: &str, policy: ExtensionPolicy) -> Result<ExtensionSegment> {
    Ok(outgoing_for_policy(db, destination, STREAM, WRITER, policy)?.unwrap())
}

#[derive(Default)]
struct Cloud {
    object: Option<Vec<u8>>,
    gets: usize,
    puts: usize,
}

impl Cloud {
    fn retry(&mut self, db: &Connection, policy: ExtensionPolicy) -> Result<()> {
        if let Some(original) = frozen_upload(db, ROOT, STREAM, WRITER)? {
            self.gets += 1;
            reconcile_frozen(db, ROOT, &original, self.object.as_deref(), policy)?;
        }
        if let Some(segment) = outgoing_for_policy(db, ROOT, STREAM, WRITER, policy)? {
            self.puts += 1;
            self.object = Some(segment.bytes()?);
            acknowledge(db, ROOT, &segment)?;
        }
        Ok(())
    }
}

#[test]
fn disabled_retry_probes_original_without_put_even_after_lost_ack() -> Result<()> {
    let all = ExtensionPolicy::default();
    let off = ExtensionPolicy {
        translation_preferences: false,
        ..books_only()
    };
    for accepted in [false, true] {
        let root = tempfile::tempdir()?;
        let file = root.path().join("queue");
        let db = Connection::open(&file)?;
        seed(&db)?;
        assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 2);
        let original = next(&db, ROOT, all)?;
        let bytes = original.bytes()?;
        let mut cloud = Cloud {
            object: accepted.then(|| bytes.clone()),
            ..Default::default()
        };
        drop(db);
        let db = Connection::open(&file)?;
        assert!(outgoing_for_policy(&db, ROOT, STREAM, WRITER, off)?.is_none());
        assert!(reconcile_frozen(&db, ROOT, &original, Some(b"mismatch"), off).is_err());
        assert_eq!(
            frozen_upload(&db, ROOT, STREAM, WRITER)?,
            Some(original.clone())
        );
        cloud.retry(&db, off)?;
        assert_eq!((cloud.gets, cloud.puts), (1, 0));
        assert_eq!(
            checkpoint(&db, ROOT, STREAM, WRITER, Direction::Outgoing)?,
            u64::from(accepted)
        );
        cloud.retry(&db, all)?;
        assert_eq!((cloud.gets, cloud.puts), (1, usize::from(!accepted)));
        assert_eq!(cloud.object, Some(bytes));
        acknowledge(&db, ROOT, &original)?;
    }
    Ok(())
}

#[test]
fn verified_absence_repackages_only_enabled_entities() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let all = ExtensionPolicy::default();
    seed(&db)?;
    capture_snapshot(&db, ROOT, WRITER, all)?;
    let frozen = next(&db, ROOT, all)?;
    assert!(outgoing_for_policy(&db, ROOT, STREAM, WRITER, books_only())?.is_none());
    reconcile_frozen(&db, ROOT, &frozen, None, books_only())?;
    let only = next(&db, ROOT, books_only())?;
    assert_eq!(only.sequence, frozen.sequence);
    assert_eq!(only.operations.len(), 1);
    assert_eq!(
        only.operations[0].entity_kind,
        ExtensionEntityKind::TranslationBook
    );
    acknowledge(&db, ROOT, &only)?;
    assert!(acknowledge(&db, ROOT, &frozen).is_err());
    let rest = next(&db, ROOT, all)?;
    assert_eq!(rest.operations.len(), 1);
    assert_eq!(
        rest.operations[0].entity_kind,
        ExtensionEntityKind::TranslationProfile
    );
    acknowledge(&db, ROOT, &rest)?;
    acknowledge(&db, ROOT, &only)?;
    Ok(())
}

#[test]
fn mixed_segment_reopens_and_drains_each_entity_once() -> Result<()> {
    let root = tempfile::tempdir()?;
    let file = root.path().join("target");
    let source = Connection::open_in_memory()?;
    let all = ExtensionPolicy::default();
    seed(&source)?;
    capture_snapshot(&source, ROOT, WRITER, all)?;
    let first = next(&source, ROOT, all)?;
    acknowledge(&source, ROOT, &first)?;
    apply_extensions(
        &source,
        ExtensionBundle {
            books: vec![book("off")],
            ..Default::default()
        },
        all,
    )?;
    capture_snapshot(&source, ROOT, WRITER, all)?;
    let second = next(&source, ROOT, all)?;
    let db = Connection::open(&file)?;
    for segment in [&first, &second] {
        assert_eq!(
            replay_segment(&db, ROOT, &segment.path()?, &segment.bytes()?, books_only())?,
            1
        );
    }
    assert_eq!(received_checkpoint(&db, ROOT, STREAM, WRITER)?, 2);
    assert_eq!(
        checkpoint(&db, ROOT, STREAM, WRITER, Direction::Incoming)?,
        0
    );
    let before = export_extensions(&db, all)?;
    assert!(before.profiles.is_empty());
    assert_eq!(before.books, vec![book("off")]);
    drop(db);
    let db = Connection::open(&file)?;
    assert_eq!(replay_pending(&db, ROOT, books_only())?, 0);
    assert_eq!(replay_pending(&db, ROOT, all)?, 1);
    assert_eq!(replay_pending(&db, ROOT, all)?, 0);
    assert_eq!(
        replay_segment(&db, ROOT, &first.path()?, &first.bytes()?, all)?,
        0
    );
    assert_eq!(
        checkpoint(&db, ROOT, STREAM, WRITER, Direction::Incoming)?,
        2
    );
    assert_eq!(export_extensions(&db, all)?.profiles, vec![profile()]);
    assert_eq!(capture_snapshot(&db, ROOT, "other", all)?, 0);
    Ok(())
}

#[test]
fn first_capture_per_root_and_tombstones_keep_global_generation() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let all = ExtensionPolicy::default();
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 0);
    seed(&db)?;
    let mut original = None;
    for dest in [ROOT, "account-b-root-one", "account-a-root-two"] {
        assert_eq!(capture_snapshot(&db, dest, WRITER, all)?, 2);
        assert_eq!(capture_snapshot(&db, dest, WRITER, all)?, 0);
        let segment = next(&db, dest, all)?;
        assert_eq!(&*original.get_or_insert(segment.clone()), &segment);
        acknowledge(&db, dest, &segment)?;
        acknowledge(&db, dest, &segment)?;
    }
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 0);
    db.execute(
        "DELETE FROM translation_extension_profiles WHERE entity_id='demo'",
        [],
    )?;
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, books_only())?, 0);
    for dest in [ROOT, "account-b-root-one"] {
        assert_eq!(capture_snapshot(&db, dest, WRITER, all)?, 1);
        let tombstone = next(&db, dest, all)?;
        assert_eq!(tombstone.operations.len(), 1);
        assert_eq!(tombstone.operations[0].operation, ExtensionOpKind::Delete);
        assert!(tombstone.operations[0].payload.is_null());
        acknowledge(&db, dest, &tombstone)?;
        assert_eq!(capture_snapshot(&db, dest, WRITER, all)?, 0);
    }
    Ok(())
}

#[test]
fn legacy_local_head_and_sent_id_do_not_suppress_a_new_destination() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let all = ExtensionPolicy::default();
    seed(&db)?;
    capture_snapshot(&db, ROOT, WRITER, all)?;
    let first = next(&db, ROOT, all)?;
    acknowledge(&db, ROOT, &first)?;
    // Simulate a V1 snapshot: only ext_local_heads and ext_sent survive
    // as evidence of this writer's delivery, with no incoming entity head.
    db.execute("DELETE FROM ext_confirmed_heads", [])?;
    db.execute("DELETE FROM ext_entity_heads", [])?;
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 0);
    assert_eq!(capture_snapshot(&db, "b", WRITER, all)?, 2);
    let copy = next(&db, "b", all)?;
    assert_eq!(copy, first);
    acknowledge(&db, "b", &copy)?;
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 0);
    Ok(())
}

#[test]
fn legacy_receipt_requires_verified_reread_without_resetting_chain() -> Result<()> {
    let source = Connection::open_in_memory()?;
    let all = ExtensionPolicy::default();
    seed(&source)?;
    capture_snapshot(&source, ROOT, WRITER, all)?;
    let first = next(&source, ROOT, all)?;
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE ext_segment_receipts(destination,stream,writer,sequence,digest,
         PRIMARY KEY(destination,stream,writer,sequence));
         CREATE TABLE ext_stream_checkpoint(destination,stream,writer,direction,sequence,digest,
         PRIMARY KEY(destination,stream,writer,direction));",
    )?;
    db.execute(
        "INSERT INTO ext_segment_receipts VALUES(?1,?2,?3,1,?4)",
        params![ROOT, STREAM.namespace(), WRITER, first.digest()?],
    )?;
    db.execute(
        "INSERT INTO ext_stream_checkpoint VALUES(?1,?2,?3,'incoming',1,?4)",
        params![ROOT, STREAM.namespace(), WRITER, first.digest()?],
    )?;
    db.execute(
        "INSERT INTO ext_stream_checkpoint VALUES(?1,?2,?3,'outgoing',1,?4)",
        params![ROOT, STREAM.namespace(), WRITER, first.digest()?],
    )?;
    ensure_schema(&db)?;
    db.execute(
        "UPDATE ext_stream_checkpoint SET sequence=2 WHERE direction='outgoing'",
        [],
    )?;
    acknowledge(&db, ROOT, &first)?;
    let mut wrong = first.clone();
    wrong.operations[0].generation += 1;
    assert!(acknowledge(&db, ROOT, &wrong).is_err());
    assert_eq!(received_checkpoint(&db, ROOT, STREAM, WRITER)?, 0);
    assert_eq!(
        replay_segment(&db, ROOT, &first.path()?, &first.bytes()?, books_only())?,
        1
    );
    ensure_schema(&db)?;
    assert_eq!(received_checkpoint(&db, ROOT, STREAM, WRITER)?, 1);
    assert_eq!(replay_pending(&db, ROOT, all)?, 1);
    assert_eq!(replay_pending(&db, ROOT, all)?, 0);
    Ok(())
}

#[test]
fn excluded_books_are_omitted_from_diff_outbox_and_frozen_packages() -> Result<()> {
    let all = ExtensionPolicy::default();

    // A previously captured book that becomes quarantined produces no Delete
    // tombstone and no head generation bump.
    let db = Connection::open_in_memory()?;
    db.execute_batch(
        "CREATE TABLE local_books(id TEXT PRIMARY KEY,availability TEXT,status TEXT);",
    )?;
    seed(&db)?;
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 2);
    let first = next(&db, ROOT, all)?;
    acknowledge(&db, ROOT, &first)?;
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 0);
    db.execute(
        "INSERT INTO local_books VALUES('book','quarantine','ok')",
        [],
    )?;
    assert_eq!(capture_snapshot(&db, ROOT, WRITER, all)?, 0);
    assert!(outgoing_for_policy(&db, ROOT, STREAM, WRITER, all)?.is_none());
    let head_gen: u64 = db.query_row(
        "SELECT generation FROM ext_entity_heads WHERE entity_kind=?1 AND entity_id='book'",
        [serde_json::to_string(
            &ExtensionEntityKind::TranslationBook,
        )?],
        |r| r.get(0),
    )?;
    assert_eq!(head_gen, first.operations[1].generation);

    // A queued operation for a taken-down book is dropped from the outbox
    // while other enabled entities remain deliverable.
    let queued = Connection::open_in_memory()?;
    queued.execute_batch(
        "CREATE TABLE local_books(id TEXT PRIMARY KEY,availability TEXT,status TEXT);",
    )?;
    seed(&queued)?;
    assert_eq!(capture_snapshot(&queued, ROOT, WRITER, all)?, 2);
    queued.execute(
        "INSERT INTO local_books VALUES('book','ready','taken_down')",
        [],
    )?;
    let filtered = next(&queued, ROOT, all)?;
    assert_eq!(filtered.operations.len(), 1);
    let wire = String::from_utf8(filtered.bytes()?)?;
    assert!(!wire.contains("\"translation.book.v1\""));
    assert!(wire.contains("\"translation.profile.v1\""));
    acknowledge(&queued, ROOT, &filtered)?;

    // A frozen segment containing excluded data is never returned for PUT;
    // confirmed absence thaws it and repackages only the remaining op.
    let frozen_db = Connection::open_in_memory()?;
    frozen_db.execute_batch(
        "CREATE TABLE local_books(id TEXT PRIMARY KEY,availability TEXT,status TEXT);",
    )?;
    seed(&frozen_db)?;
    assert_eq!(capture_snapshot(&frozen_db, ROOT, WRITER, all)?, 2);
    let frozen = next(&frozen_db, ROOT, all)?;
    assert_eq!(frozen.operations.len(), 2);
    frozen_db.execute(
        "INSERT INTO local_books VALUES('book','quarantine','ok')",
        [],
    )?;
    assert!(outgoing_for_policy(&frozen_db, ROOT, STREAM, WRITER, all)?.is_none());
    reconcile_frozen(&frozen_db, ROOT, &frozen, None, all)?;
    let repacked = next(&frozen_db, ROOT, all)?;
    assert_eq!(repacked.sequence, frozen.sequence);
    assert_eq!(repacked.operations.len(), 1);
    let repacked_wire = String::from_utf8(repacked.bytes()?)?;
    assert!(!repacked_wire.contains("\"translation.book.v1\""));
    acknowledge(&frozen_db, ROOT, &repacked)?;

    // An object already received by remote before quarantine is verified and
    // reconciled without issuing another upload.
    let delivered_db = Connection::open_in_memory()?;
    delivered_db.execute_batch(
        "CREATE TABLE local_books(id TEXT PRIMARY KEY,availability TEXT,status TEXT);",
    )?;
    seed(&delivered_db)?;
    assert_eq!(capture_snapshot(&delivered_db, ROOT, WRITER, all)?, 2);
    let delivered = next(&delivered_db, ROOT, all)?;
    let delivered_bytes = delivered.bytes()?;
    delivered_db.execute(
        "INSERT INTO local_books VALUES('book','ready','taken_down')",
        [],
    )?;
    assert!(outgoing_for_policy(&delivered_db, ROOT, STREAM, WRITER, all)?.is_none());
    assert!(reconcile_frozen(&delivered_db, ROOT, &delivered, Some(b"mismatch"), all).is_err());
    reconcile_frozen(&delivered_db, ROOT, &delivered, Some(&delivered_bytes), all)?;
    assert_eq!(
        checkpoint(&delivered_db, ROOT, STREAM, WRITER, Direction::Outgoing)?,
        delivered.sequence
    );
    Ok(())
}

#[test]
fn reset_delivery_recaptures_enabled_streams_under_repaired_writer() -> Result<()> {
    let db = Connection::open_in_memory()?;
    let all = ExtensionPolicy::default();
    seed(&db)?;
    capture_snapshot(&db, ROOT, "writer-old", all)?;
    let first = outgoing_for_policy(&db, ROOT, STREAM, "writer-old", all)?.unwrap();
    acknowledge(&db, ROOT, &first)?;
    assert_eq!(capture_snapshot(&db, ROOT, "writer-old", all)?, 0);
    let generation_before: u64 = db.query_row(
        "SELECT generation FROM ext_entity_heads WHERE entity_id='demo'",
        [],
        |r| r.get(0),
    )?;
    reset_delivery(&db, ROOT)?;
    let counts: (i64, i64, i64, i64) = db.query_row(
        "SELECT (SELECT count(*) FROM ext_confirmed_heads WHERE destination=?1),
                (SELECT count(*) FROM ext_upload_receipts WHERE destination=?1),
                (SELECT count(*) FROM ext_stream_checkpoint WHERE destination=?1 AND direction='outgoing'),
                (SELECT count(*) FROM ext_uploads WHERE destination=?1)",
        [ROOT],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    assert_eq!(counts, (0, 0, 0, 0));
    let repaired_writer = "writer-repaired";
    assert_eq!(capture_snapshot(&db, ROOT, repaired_writer, all)?, 2);
    let generation_after: u64 = db.query_row(
        "SELECT generation FROM ext_entity_heads WHERE entity_id='demo'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(generation_after, generation_before);
    let repaired = outgoing_for_policy(&db, ROOT, STREAM, repaired_writer, all)?.unwrap();
    assert_eq!(repaired.writer, repaired_writer);
    assert_eq!(repaired.sequence, 1);
    assert_eq!(repaired.operations.len(), 2);
    assert!(
        repaired
            .operations
            .iter()
            .all(|op| op.writer == repaired_writer)
    );
    acknowledge(&db, ROOT, &repaired)?;
    assert_eq!(
        checkpoint(&db, ROOT, STREAM, repaired_writer, Direction::Outgoing)?,
        1
    );
    Ok(())
}
