pub(crate) const VERSION: i64 = 6;

const TABLES: [&str; 3] = [
    "reader_toc_nodes",
    "epub_definition_ranges",
    "reader_catalog_state",
];

fn cascades(db: &rusqlite::Connection, table: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list(?1)
         WHERE [table]='local_books' AND [from]='book_id' AND [to]='id' AND on_delete='CASCADE')",
        [table],
        |row| row.get(0),
    )
}

pub(crate) fn is_current(db: &rusqlite::Connection) -> rusqlite::Result<bool> {
    for table in TABLES {
        if !cascades(db, table)? {
            return Ok(false);
        }
    }
    db.query_row(
        "SELECT count(*)=3 FROM sqlite_schema WHERE type='index'
         AND name IN ('reader_toc_children','reader_toc_target','epub_definition_ranges_chapter')",
        [],
        |row| row.get(0),
    )
}

pub(crate) fn migrate(tx: &rusqlite::Transaction<'_>) -> rusqlite::Result<()> {
    // Early v6 databases have the same columns but lack the book foreign keys.
    // Rebuild only those tables, retaining every generation with a live parent.
    let mut rebuild = Vec::new();
    for table in TABLES {
        if tx.table_exists(None, table)? && !cascades(tx, table)? {
            tx.execute_batch(&format!("ALTER TABLE {table} RENAME TO old_v6_{table}"))?;
            rebuild.push(table);
        }
    }
    let schema = include_str!("v6.sql");
    tx.execute_batch(schema)?;
    if !rebuild.is_empty() {
        for table in rebuild {
            tx.execute_batch(&format!(
                "INSERT INTO {table} SELECT * FROM old_v6_{table}
                 WHERE book_id IN (SELECT id FROM local_books);
                 DROP TABLE old_v6_{table};"
            ))?;
        }
        // The renamed tables held the original index names until DROP TABLE.
        tx.execute_batch(schema)?;
    }
    tx.pragma_update(None, "user_version", VERSION)
}
