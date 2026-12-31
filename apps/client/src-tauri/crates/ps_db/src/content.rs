use anyhow::{Result, ensure};
use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use rusqlite::{Connection, functions::FunctionFlags, params};
use std::io::{Read, Write};

fn pack(s: &str) -> Result<Vec<u8>> {
    let mut e = DeflateEncoder::new(Vec::new(), Compression::fast());
    e.write_all(s.as_bytes())?;
    Ok(e.finish()?)
}
pub(crate) fn unpack(bytes: &[u8]) -> std::io::Result<String> {
    let mut s = String::new();
    DeflateDecoder::new(bytes)
        .take(512 * 1024 * 1024 + 1)
        .read_to_string(&mut s)?;
    if s.len() > 512 * 1024 * 1024 {
        return Err(std::io::Error::other("chapter too large"));
    }
    Ok(s)
}
pub fn register(db: &Connection) -> Result<()> {
    db.create_scalar_function(
        "ps_inflate",
        1,
        FunctionFlags::SQLITE_UTF8
            | FunctionFlags::SQLITE_DETERMINISTIC
            | FunctionFlags::SQLITE_INNOCUOUS,
        |ctx| {
            ctx.get::<Option<Vec<u8>>>(0)?
                .map(|bytes| {
                    unpack(&bytes).map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
                })
                .transpose()
        },
    )?;
    Ok(())
}
pub struct ChapterContent {
    pub paragraphs: Vec<String>,
    pub html: Option<String>,
}
pub fn read_chapter_content(db: &Connection, spine_id: &str) -> Result<ChapterContent> {
    let (json,html):(String,Option<String>)=db.prepare_cached("SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob),'[]'),coalesce(html,ps_inflate(html_blob)) FROM spine_items WHERE id=?")?.query_row([spine_id],|r|Ok((r.get(0)?,r.get(1)?)))?;
    Ok(ChapterContent {
        paragraphs: serde_json::from_str(&json)?,
        html,
    })
}
pub fn write_chapter_content(
    db: &Connection,
    spine_id: &str,
    paragraphs: &[String],
    html: Option<&str>,
) -> Result<()> {
    let format: String = db
        .prepare_cached(
            "SELECT format FROM local_books b JOIN spine_items s ON b.id=s.book_id WHERE s.id=?",
        )?
        .query_row([spine_id], |r| r.get(0))?;
    let html = html
        .filter(|_| !matches!(format.as_str(), "TXT" | "MD"))
        .map(pack)
        .transpose()?;
    let count = paragraphs.iter().map(|s| s.chars().count()).sum::<usize>();
    let bytes = pack(&serde_json::to_string(paragraphs)?)?;
    ensure!(db.prepare_cached("UPDATE spine_items SET paragraphs_blob=?,html_blob=?,plain_chars=?,content_codec='deflate_v1',content_version=max(1,content_version),html=NULL,paragraphs_json=NULL WHERE id=?")?.execute(params![bytes,html,count,spine_id])?==1);
    Ok(())
}
pub fn compact_book_content(db: &Connection, book_id: &str) -> Result<usize> {
    let mut count = 0;
    let mut cursor = -1i64;
    loop {
        let tx = db
            .is_autocommit()
            .then(|| db.unchecked_transaction())
            .transpose()?;
        let batch=db.prepare_cached("SELECT id,ordinal FROM spine_items WHERE book_id=? AND ordinal>? AND content_codec='plain' AND paragraphs_json IS NOT NULL ORDER BY ordinal LIMIT 16")?.query_map(params![book_id,cursor],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        if batch.is_empty() {
            break;
        }
        for (id, ordinal) in batch {
            let ch = read_chapter_content(db, &id)?;
            if !ch.paragraphs.is_empty()
                || ch.html.as_deref().is_none_or(str::is_empty)
                || db.query_row(
                    "SELECT format NOT IN ('TXT','MD') FROM local_books WHERE id=?",
                    [book_id],
                    |r| r.get::<_, bool>(0),
                )?
            {
                write_chapter_content(db, &id, &ch.paragraphs, ch.html.as_deref())?;
                count += 1;
            }
            cursor = ordinal;
        }
        if let Some(tx) = tx {
            tx.commit()?;
        }
    }
    Ok(count)
}
