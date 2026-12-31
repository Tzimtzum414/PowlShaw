use super::*;
pub(super) fn schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS translation_cache(
        book_id TEXT NOT NULL REFERENCES local_books(id) ON DELETE CASCADE,
        chapter_key TEXT NOT NULL, paragraph_index INTEGER NOT NULL,
        provider_id TEXT NOT NULL,target_lang TEXT NOT NULL,source_hash TEXT NOT NULL,
        translated_text TEXT NOT NULL,created_at INTEGER NOT NULL,
        PRIMARY KEY(book_id,chapter_key,paragraph_index,provider_id,target_lang,source_hash)
    ) STRICT;",
    )?;
    Ok(())
}
pub fn clear_cache(
    db: &Connection,
    book_id: Option<&str>,
    provider_id: Option<&str>,
) -> Result<usize> {
    Ok(db.execute("DELETE FROM translation_cache WHERE (?1 IS NULL OR book_id=?1) AND (?2 IS NULL OR provider_id=?2)",params![book_id,provider_id])?)
}
pub(super) fn guard(db: &Connection, id: &str) -> Result<()> {
    let mut stmt = db.prepare_cached("SELECT source_kind!='reading_book' OR (status!='taken_down' AND enrolled=1 AND NOT EXISTS(SELECT 1 FROM denied_local_books WHERE id=?1)) FROM local_books WHERE id=?1")?;
    let allowed: bool = stmt
        .query_row([id], |r| r.get(0))
        .optional()?
        .unwrap_or(false);
    ensure!(allowed, "book_taken_down");
    Ok(())
}
pub(super) struct Key<'a> {
    pub request: &'a Request,
    pub profile: &'a Profile,
    pub paragraph: &'a Paragraph,
    pub hash: String,
}
impl Key<'_> {
    pub fn read(&self, db: &Connection) -> Result<Option<String>> {
        Ok(db.query_row("SELECT translated_text FROM translation_cache WHERE book_id=? AND chapter_key=? AND paragraph_index=? AND provider_id=? AND target_lang=? AND source_hash=?",
            params![self.request.book_id,self.request.chapter_key,self.paragraph.paragraph_index,self.profile.id,self.request.target_language,self.hash],|r|r.get(0)).optional()?)
    }
    pub fn write(&self, db: &Connection, text: &str) -> Result<()> {
        let inserted = db.execute("INSERT OR REPLACE INTO translation_cache(book_id,chapter_key,paragraph_index,provider_id,target_lang,source_hash,translated_text,created_at)
        SELECT ?1,?2,?3,?4,?5,?6,?7,unixepoch()*1000 FROM local_books WHERE id=?1 AND
        (source_kind!='reading_book' OR (status!='taken_down' AND enrolled=1 AND NOT EXISTS(SELECT 1 FROM denied_local_books WHERE id=?1)))",
            params![self.request.book_id,self.request.chapter_key,self.paragraph.paragraph_index,self.profile.id,self.request.target_language,self.hash,text])?;
        ensure!(inserted == 1, "book_taken_down");
        Ok(())
    }
}
