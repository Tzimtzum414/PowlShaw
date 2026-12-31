use anyhow::{Result, ensure};
pub(super) fn migrate(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    ensure!(version <= 4, "unsupported database");
    if version < 4 {
        tx.execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS chapter_fts USING fts5(book_id UNINDEXED,ordinal UNINDEXED,paragraph UNINDEXED,body,tokenize='trigram');")?;
        tx.execute_batch(include_str!("v4.sql"))?;
        // Only legacy index-only chapters need the expensive shadow-table index.
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM spine_items WHERE paragraphs_json IS NULL AND paragraphs_blob IS NULL)
             AND EXISTS(SELECT 1 FROM old_fts_content)",
            [],
            |row| row.get::<_, bool>(0),
        )? {
            tx.execute_batch(
                "CREATE INDEX old_lookup ON old_fts_content(c0,c1,c2);
                 UPDATE spine_items AS s SET paragraphs_json=(
                   SELECT json_group_array(body) FROM (SELECT body FROM old_fts_content c
                   JOIN old_fts f ON f.rowid=c.id WHERE c.c0=s.book_id AND c.c1=s.ordinal ORDER BY c.c2)
                 ) WHERE paragraphs_json IS NULL AND paragraphs_blob IS NULL
                 AND EXISTS(SELECT 1 FROM old_fts_content WHERE c0=s.book_id AND c1=s.ordinal);",
            )?;
        }
        // V3 cursors refer to the discarded index. Restart even partially indexed
        // books at zero, including text imported before the first worker pass.
        tx.execute_batch(
            "DELETE FROM pending_fts_index;
             INSERT INTO pending_fts_index(book_id,queued_at,next_ordinal,next_paragraph)
             SELECT b.id,unixepoch()*1000,0,0 FROM local_books b
             WHERE b.status!='taken_down'
               AND NOT EXISTS(SELECT 1 FROM pending_book_purges WHERE book_id=b.id)
               AND NOT EXISTS(SELECT 1 FROM denied_local_books d WHERE d.id=b.id AND d.reason='taken_down')
               AND EXISTS(SELECT 1 FROM spine_items s WHERE s.book_id=b.id
                          AND (s.paragraphs_json IS NOT NULL OR s.paragraphs_blob IS NOT NULL));
             DROP TABLE old_fts;
             PRAGMA user_version=4;",
        )?;
    }
    Ok(())
}
