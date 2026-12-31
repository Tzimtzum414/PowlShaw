use anyhow::{Result, ensure};
pub(super) fn migrate(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
    ensure!(version <= 4, "unsupported database");
    if version < 4 {
        tx.execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS chapter_fts USING fts5(book_id UNINDEXED,ordinal UNINDEXED,paragraph UNINDEXED,body,tokenize='trigram');")?;
        tx.execute_batch(include_str!("v4.sql"))?;
    }
    Ok(())
}
