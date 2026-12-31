use crate::{Partition, content};
use anyhow::{Result, ensure};
use rusqlite::Connection;

pub fn checkpoint(db: &Connection) -> Result<()> {
    ensure!(
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r
            .get::<_, i64>(0))?
            == 0,
        "database busy"
    );
    Ok(())
}
pub fn compact_partition(p: &Partition) -> Result<usize> {
    let db = &p.db;
    let books=db.prepare("SELECT id FROM local_books WHERE status!='taken_down' AND NOT EXISTS(SELECT 1 FROM denied_local_books WHERE id=local_books.id)")?.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut count = 0;
    for book in books {
        count += content::compact_book_content(db, &book)?;
    }
    checkpoint(db)?;
    db.execute_batch("PRAGMA auto_vacuum=INCREMENTAL; VACUUM;")?;
    checkpoint(db)?;
    Ok(count)
}

/// Count only pages actually returned to the filesystem, not a WAL that
/// happened to contain unrelated commits before this cleanup.
pub fn reclaim_pages(db: &Connection) -> Result<u64> {
    let bytes = || {
        db.query_row(
            "SELECT page_count*page_size FROM pragma_page_count,pragma_page_size",
            [],
            |r| r.get::<_, u64>(0),
        )
    };
    let before = bytes()?;
    // incremental_vacuum yields a row per reclaimed page. Drain the statement.
    let mut vacuum = db.prepare("PRAGMA incremental_vacuum")?;
    {
        let mut rows = vacuum.query([])?;
        while rows.next()?.is_some() {}
    }
    drop(vacuum);
    db.execute_batch("PRAGMA shrink_memory")?;
    checkpoint(db)?;
    Ok(before.saturating_sub(bytes()?))
}
