use anyhow::Result;
use rusqlite::{Connection, Transaction};

pub(super) const VERSION: i64 = 5;

const ADDITIONS: &[(&str, &[(&str, &str)])] = &[
    (
        "spine_image_slots",
        &[
            ("semantic", "TEXT"),
            ("placement", "TEXT"),
            ("action", "TEXT"),
            ("confidence", "TEXT"),
            ("size_source", "TEXT"),
            ("display_width_em", "REAL"),
            ("display_height_em", "REAL"),
            ("vertical_align", "TEXT"),
            ("classifier_version", "INTEGER NOT NULL DEFAULT 0"),
            ("target_ref_id", "TEXT"),
        ],
    ),
    (
        "epub_links",
        &[
            ("target_occurrence", "INTEGER"),
            ("target_start_utf16", "INTEGER"),
            ("target_end_utf16", "INTEGER"),
            ("printed_page_label", "TEXT"),
            ("preview_kind", "TEXT"),
            ("source_range_start", "INTEGER"),
            ("source_range_end", "INTEGER"),
            ("original_kind", "TEXT"),
            ("candidates_json", "TEXT"),
        ],
    ),
    (
        "epub_definitions",
        &[
            ("preview_kind", "TEXT"),
            ("printed_page_label", "TEXT"),
            ("image_occurrence", "INTEGER"),
            ("image_alt", "TEXT"),
            ("image_caption", "TEXT"),
            ("candidates_json", "TEXT"),
            ("has_heimu", "INTEGER NOT NULL DEFAULT 0"),
        ],
    ),
];

// Use the same column list for read-only opens and repairs. Only the static
// declarations above supply identifiers and types to ALTER TABLE.
fn missing_columns(db: &Connection) -> Result<Vec<String>> {
    let mut info = db.prepare("SELECT name FROM pragma_table_info(?)")?;
    let mut changes = Vec::new();
    for &(table, columns) in ADDITIONS {
        let existing = info
            .query_map([table], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for &(name, ty) in columns {
            if !existing.iter().any(|col| col.eq_ignore_ascii_case(name)) {
                changes.push(format!("ALTER TABLE {table} ADD COLUMN {name} {ty}"));
            }
        }
    }
    Ok(changes)
}

pub(super) fn is_current(db: &Connection) -> Result<bool> {
    let installed: bool = db.query_row(
        "SELECT count(*)=5 FROM sqlite_schema WHERE
         (type='table' AND name IN ('epub_index_entries','byos_sync_attempts')) OR
         (type='index' AND name IN ('epub_index_entries_chapter','epub_index_entries_term',
                                    'byos_sync_attempts_destination'))",
        [],
        |r| r.get(0),
    )?;
    Ok(installed && missing_columns(db)?.is_empty())
}

pub(super) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    for change in missing_columns(tx)? {
        tx.execute_batch(&change)?;
    }
    tx.execute_batch(include_str!("v5.sql"))?;
    tx.pragma_update(None, "user_version", VERSION)?;
    Ok(())
}
