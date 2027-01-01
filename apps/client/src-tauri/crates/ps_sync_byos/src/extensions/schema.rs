//! Storage for extension streams. Core journal tables are deliberately independent.
use anyhow::Result;
use rusqlite::Connection;

pub fn ensure_schema(db: &Connection) -> Result<()> {
    if db.table_exists(None, "partition_identity")? {
        let scope: String =
            db.query_row("SELECT scope FROM partition_identity", [], |r| r.get(0))?;
        anyhow::ensure!(scope == "device", "partition_mismatch");
    }
    // V1 recorded a receipt even when policy discarded part of the segment.
    // Schedule those exact receipts for a verified, one-time reread. Do not
    // reset the immutable cursor or lose the original collision evidence.
    super::atomic(db, || {
        let legacy = !db.table_exists(None, "ext_legacy_receipts")?;
        db.execute_batch(SCHEMA)?;
        if legacy {
            db.execute_batch(
                "INSERT INTO ext_legacy_receipts
                 SELECT destination,stream,writer,sequence FROM ext_segment_receipts;
                 INSERT OR IGNORE INTO ext_upload_receipts
                 SELECT destination,stream,writer,sequence,digest FROM ext_stream_checkpoint
                 WHERE direction='outgoing' AND sequence>0",
            )?;
        }
        Ok(())
    })?;
    Ok(())
}

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS ext_stream_checkpoint (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')),
    sequence INTEGER NOT NULL CHECK(sequence >= 0), digest TEXT NOT NULL,
    PRIMARY KEY(destination,stream,writer,direction)
);
CREATE TABLE IF NOT EXISTS ext_segment_receipts (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    sequence INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(destination,stream,writer,sequence)
);
CREATE TABLE IF NOT EXISTS ext_legacy_receipts (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    PRIMARY KEY(destination,stream,writer,sequence)
);
CREATE TABLE IF NOT EXISTS ext_pending_apply (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    sequence INTEGER NOT NULL, operation_id TEXT NOT NULL,
    PRIMARY KEY(destination,stream,writer,sequence,operation_id),
    FOREIGN KEY(stream,operation_id) REFERENCES ext_ops(stream,operation_id)
);
CREATE TABLE IF NOT EXISTS ext_upload_receipts (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    sequence INTEGER NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY(destination,stream,writer,sequence)
);
CREATE TABLE IF NOT EXISTS ext_confirmed_heads (
    destination TEXT NOT NULL, entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    generation INTEGER NOT NULL, payload_digest TEXT NOT NULL,
    PRIMARY KEY(destination,entity_kind,entity_id)
);
CREATE TABLE IF NOT EXISTS ext_sent (
    destination TEXT NOT NULL, stream TEXT NOT NULL, operation_id TEXT NOT NULL,
    PRIMARY KEY(destination,stream,operation_id)
);
CREATE TABLE IF NOT EXISTS ext_ops (
    stream TEXT NOT NULL, operation_id TEXT NOT NULL,
    writer TEXT NOT NULL, operation_json TEXT NOT NULL,
    PRIMARY KEY(stream,operation_id)
);
CREATE TABLE IF NOT EXISTS ext_uploads (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    segment_json TEXT NOT NULL, PRIMARY KEY(destination,stream,writer)
);
CREATE TABLE IF NOT EXISTS ext_outbox (
    destination TEXT NOT NULL, stream TEXT NOT NULL, writer TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    PRIMARY KEY(destination,stream,operation_id),
    FOREIGN KEY(stream,operation_id) REFERENCES ext_ops(stream,operation_id)
);
CREATE TABLE IF NOT EXISTS ext_entity_heads (
    entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL, generation INTEGER NOT NULL,
    operation_id TEXT NOT NULL, PRIMARY KEY(entity_kind,entity_id)
);
CREATE TABLE IF NOT EXISTS ext_applied (
    stream TEXT NOT NULL, operation_id TEXT NOT NULL,
    PRIMARY KEY(stream,operation_id),
    FOREIGN KEY(stream,operation_id) REFERENCES ext_ops(stream,operation_id)
);
CREATE TABLE IF NOT EXISTS ext_compat_pending (
    stream TEXT NOT NULL, operation_id TEXT NOT NULL, operation_json TEXT NOT NULL,
    PRIMARY KEY(stream,operation_id)
);
CREATE TABLE IF NOT EXISTS dictionary_catalog (
    dictionary_id TEXT PRIMARY KEY, profile_json TEXT NOT NULL, sort_order INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dictionary_installations (
    dictionary_id TEXT PRIMARY KEY, content_digest TEXT NOT NULL,
    byte_size INTEGER NOT NULL, local_path TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS font_catalog (
    content_digest TEXT NOT NULL, face_index INTEGER NOT NULL, face_json TEXT NOT NULL,
    PRIMARY KEY(content_digest,face_index)
);
CREATE TABLE IF NOT EXISTS font_installations (
    content_digest TEXT PRIMARY KEY, local_path TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS font_favorites (
    family_json TEXT PRIMARY KEY, sort_order INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS font_recents (
    family_json TEXT PRIMARY KEY, sort_order INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS font_family_rules (
    family_name TEXT PRIMARY KEY, rule_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS font_preferences (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), preference_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS translation_extension_profiles (
    entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL, profile_json TEXT NOT NULL,
    PRIMARY KEY(entity_kind,entity_id)
);
CREATE TABLE IF NOT EXISTS ext_staged_profiles (
    entity_id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS reading_habits_ext (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), habits_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ext_local_heads (
    entity_kind TEXT NOT NULL, entity_id TEXT NOT NULL,
    payload_digest TEXT NOT NULL, generation INTEGER NOT NULL,
    PRIMARY KEY(entity_kind,entity_id)
);
"#;
