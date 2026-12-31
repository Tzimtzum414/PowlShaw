//! A chapter is the publication boundary. The archive and its linked documents
//! are closed before taking any writer lock. A stale WAL snapshot is retried
//! from the read of the user's locators, never by replaying stale updates.
use super::*;
use serde_json::{Value as V, json};
use std::{thread, time::Duration};

pub fn upgrade_epub(p: &Partition, book: &str, file: &mut File) -> Result<()> {
    upgrade_epub_prioritized(p, book, file, None, |_| {})
}

pub fn upgrade_epub_prioritized(
    p: &Partition,
    book: &str,
    file: &mut File,
    first: Option<usize>,
    mut committed: impl FnMut(usize),
) -> Result<()> {
    ensure!(p.scope == "device" && p.db.is_autocommit());
    let stamp = file.metadata()?.modified().ok();
    file.rewind()?;
    let mut hash = Sha256::new();
    let size = std::io::copy(&mut file.take(MAX + 1), &mut hash)?;
    ensure!(size <= MAX);
    let identity = format!("sha256:{:x}:{size}", hash.finalize());
    let verify = |db: &Connection| -> Result<()> {
        ensure!(db.query_row("SELECT EXISTS(SELECT 1 FROM local_books WHERE id=? AND stable_identity=? AND source_kind='local' AND status!='taken_down' AND availability='ready' AND format IN ('EPUB','FIXED_EPUB'))",params![book,identity],|r|r.get::<_,bool>(0))?,"EPUB source changed");
        Ok(())
    };
    verify(&p.db)?;
    let prepared = prepare(file, false, None)?;
    let mut order: Vec<_> = prepared.chapters.into_iter().enumerate().collect();
    order.sort_by_key(|(index, _)| Some(*index) != first);
    let mut published = false;
    let mut skipped = 0;
    for (index, ch) in order {
        ensure!(
            file.metadata()?.modified().ok() == stamp && file.metadata()?.len() == size,
            "source changed during extraction"
        );
        let digest = format!("{:x}", Sha256::digest(&ch.html));
        let write = || -> Result<bool> {
            let tx = p.db.unchecked_transaction()?;
            verify(&tx)?;
            let Some(spine)=tx.query_row("SELECT id FROM spine_items WHERE book_id=? AND ordinal=? AND href=? AND kind=?",
                params![book,index,ch.key,if ch.comic{"comic_page"}else{"chapter"}],|r|r.get::<_,String>(0)).optional()? else {return Ok(false);};
            let old = ps_db::content::read_chapter_content(&tx, &spine)?;
            let changed = old.paragraphs != ch.lines;
            let edits = if changed {
                let Some(map) = Reflow::new(&old.paragraphs, &ch) else {
                    return Ok(false);
                };
                let Some(edits) = map.plan(&tx, book, index, &ch.key)? else {
                    return Ok(false);
                };
                edits
            } else {
                Vec::new()
            };
            let sink = Sink::new(&tx, book)?;
            // write_chapter_content compresses before its first UPDATE.
            if changed || old.html.as_deref() != Some(&ch.html) {
                ps_db::content::write_chapter_content(&tx, &spine, &ch.lines, Some(&ch.html))?;
            }
            tx.execute(
                "UPDATE spine_items SET content_version=2,content_digest=? WHERE id=?",
                params![digest, spine],
            )?;
            for edit in edits {
                edit.apply(&tx, book)?;
            }
            if changed {
                tx.execute("INSERT OR REPLACE INTO pending_fts_index(book_id,queued_at,next_ordinal) VALUES(?,unixepoch()*1000,0)",[book])?;
            }
            if !published && !prepared.presentation.matches(&sink)? {
                // Older chapter sidecars have a different cache key.
                prepared.presentation.save(&sink)?;
            }
            ch.style(&tx, &spine)?;
            ch.bind(&sink, &spine)?;
            tx.commit()?;
            Ok(true)
        };
        let mut retries = 0;
        let done = loop {
            match write() {
                Err(e)
                    if retries < 12
                        && e.downcast_ref::<rusqlite::Error>().is_some_and(|e| {
                            matches!(
                                e.sqlite_error_code(),
                                Some(
                                    rusqlite::ErrorCode::DatabaseBusy
                                        | rusqlite::ErrorCode::DatabaseLocked
                                )
                            )
                        }) =>
                {
                    retries += 1;
                    thread::sleep(Duration::from_millis(10 * retries));
                }
                result => break result?,
            }
        };
        if done {
            published = true;
            committed(index);
        } else {
            skipped += 1;
        }
        thread::sleep(Duration::from_millis(4));
    }
    ensure!(
        skipped == 0,
        "{skipped} chapters retained their original layout"
    );
    Ok(())
}

enum Edit {
    Mark(String, V, String),
    Bookmark(String, V),
    Progress(bool, V),
}
impl Edit {
    fn apply(self, db: &Connection, book: &str) -> Result<()> {
        match self {
            Self::Mark(id, v, q) => {
                db.execute("UPDATE marks SET locator_json=?,quote=CASE WHEN quote IS NULL THEN NULL ELSE ? END WHERE id=? AND book_id=?",params![v.to_string(),q,id,book])?;
            }
            Self::Bookmark(id, v) => {
                db.execute("INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book',?,?,?)
              ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET value_json=excluded.value_json,revision=preferences.revision+1",params![book,format!("bookmark.locator:{id}"),v.to_string()])?;
            }
            Self::Progress(false, v) => {
                db.execute(
                    "UPDATE reading_progress SET current_locator=? WHERE book_id=?",
                    params![v.to_string(), book],
                )?;
            }
            Self::Progress(true, v) => {
                let point: ps_db::TextLocator = serde_json::from_value(v.clone())?;
                db.execute("UPDATE reading_progress SET furthest_locator=?,furthest_index=?,furthest_offset=? WHERE book_id=?",params![v.to_string(),point.chapter_index,ps_db::pack_locator_offset(point.paragraph_index,point.offset_utf16),book])?;
            }
        }
        Ok(())
    }
}

struct Reflow<'a> {
    old: &'a [String],
    new: &'a [String],
    before: Vec<usize>,
    after: Vec<usize>,
    images: HashMap<usize, (usize, usize)>,
}
fn visible(lines: &[String]) -> impl Iterator<Item = char> + '_ {
    lines
        .iter()
        .flat_map(|s| s.chars())
        .filter(|c| !c.is_whitespace())
}
fn starts(lines: &[String]) -> Vec<usize> {
    let mut total = 0;
    lines
        .iter()
        .map(|s| {
            let start = total;
            total += s.chars().filter(|c| !c.is_whitespace()).count();
            start
        })
        .collect()
}
fn byte(s: &str, offset: usize) -> Option<usize> {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units == offset {
            return Some(i);
        }
        units += c.len_utf16();
    }
    (units == offset).then_some(s.len())
}
fn coord(v: &V, k: &str) -> Option<usize> {
    v[k].as_u64()?.try_into().ok()
}
impl<'a> Reflow<'a> {
    fn new(old: &'a [String], ch: &'a Chapter) -> Option<Self> {
        let new = &ch.lines;
        if new.is_empty() || !visible(old).eq(visible(new)) {
            return None;
        }
        let before = starts(old);
        let after = starts(new);
        // Legacy all-block imports have one empty paragraph per image occurrence.
        // A retained illustration and the following text share a character offset.
        let mut images = HashMap::new();
        let blanks = old.iter().enumerate().filter(|(_, s)| s.is_empty());
        if blanks.clone().count() == ch.slots.len() {
            for ((p, _), (slot, _, _)) in blanks.zip(&ch.slots) {
                images.insert(p, (slot.paragraph, slot.offset_utf16.unwrap_or(0)));
            }
        }
        Some(Self {
            old,
            new,
            before,
            after,
            images,
        })
    }
    fn point(&self, p: usize, offset: usize) -> Option<(usize, usize)> {
        let line = self.old.get(p)?;
        let cut = byte(line, offset)?;
        if let Some(image) = self.images.get(&p) {
            return Some(*image);
        }
        let pos = self.before[p] + line[..cut].chars().filter(|c| !c.is_whitespace()).count();
        let end = cut == line.len() && cut > 0;
        let target = self
            .after
            .partition_point(|&n| n <= pos - usize::from(end && pos > 0))
            .saturating_sub(1);
        let text = &self.new[target];
        if self.before[p] == self.after[target] && line == text {
            return Some((target, offset));
        }
        let local = pos - self.after[target];
        let i = text
            .char_indices()
            .filter(|(_, c)| !c.is_whitespace())
            .nth(local)
            .map_or(text.len(), |(i, _)| i);
        Some((target, text[..i].encode_utf16().count()))
    }
    fn move_point(&self, v: &mut V) -> Option<()> {
        let (p, o) = self.point(
            coord(v, "paragraphIndex")?,
            coord(v, "startUtf16")
                .or_else(|| coord(v, "offsetUtf16"))
                .or_else(|| coord(v, "offset"))
                .unwrap_or(0),
        )?;
        v["paragraphIndex"] = json!(p);
        v["offsetUtf16"] = json!(o);
        for k in ["startUtf16", "offset"] {
            if v.get(k).is_some() {
                v[k] = json!(o);
            }
        }
        Some(())
    }

    fn range(&self, span: &V, q: &str) -> Option<(usize, usize, usize)> {
        let exact = |p: usize, b: usize| {
            let text = self.new.get(p)?;
            let rest = text.get(b..)?;
            if !rest.starts_with(q) {
                return None;
            }
            let start = text[..b].encode_utf16().count();
            Some((p, start, start + q.encode_utf16().count()))
        };
        if let Some(start) = coord(span, "startUtf16")
            && let Some((p, o)) = self.point(coord(span, "paragraphIndex")?, start)
            && let Some(hit) = exact(p, byte(&self.new[p], o)?)
        {
            return Some(hit);
        }
        let pre = span["prefix"].as_str().unwrap_or_default();
        let post = span["suffix"].as_str().unwrap_or_default();
        if let Some((p, b)) = restore::only_hit(self.new, &format!("{pre}{q}{post}")) {
            return exact(p, b + pre.len());
        }
        let (p, b) = restore::only_hit(self.new, q)?;
        exact(p, b)
    }
    fn mark(&self, v: &mut V, quote: &mut String) -> Option<()> {
        if quote.is_empty() {
            return self.move_point(v);
        }
        let mut ranges: Vec<(usize, usize, usize)> = vec![];
        if let Some(spans) = v["spans"].as_array().filter(|s| s.len() > 1) {
            restore::same_spans(v, quote, self.old)?;
            for span in spans {
                let text = &self.old[coord(span, "paragraphIndex")?];
                let q = &text[byte(text, coord(span, "startUtf16")?)?
                    ..byte(text, coord(span, "endUtf16")?)?];
                let (p, a, b) = self.range(span, q)?;
                if let Some(last) = ranges.last_mut()
                    && last.0 == p
                {
                    if last.2 > a
                        || !self.new[p][byte(&self.new[p], last.2)?..byte(&self.new[p], a)?]
                            .trim()
                            .is_empty()
                    {
                        return None;
                    }
                    last.2 = b;
                } else {
                    ranges.push((p, a, b));
                }
            }
        } else {
            ranges.push(self.range(v, quote)?);
        }
        let mut parts = vec![];
        let mut spans = vec![];
        for (p, a, b) in ranges {
            let text = &self.new[p];
            let i = byte(text, a)?;
            let j = byte(text, b)?;
            parts.push(&text[i..j]);
            let prefix = txt::quote_context(text[..i].chars().rev())
                .chars()
                .rev()
                .collect::<String>();
            spans.push(json!({"paragraphIndex":p,"startUtf16":a,"endUtf16":b,"prefix":prefix,"suffix":txt::quote_context(text[j..].chars())}));
        }
        *quote = parts.join("\n");
        v["exact"] = json!(quote);
        for k in [
            "paragraphIndex",
            "startUtf16",
            "endUtf16",
            "prefix",
            "suffix",
        ] {
            v[k] = spans[0][k].clone();
        }
        if spans.len() > 1 {
            v["spans"] = V::Array(spans);
        } else {
            v.as_object_mut()?.remove("spans");
        }
        Some(())
    }

    fn plan(
        &self,
        db: &Connection,
        book: &str,
        index: usize,
        key: &str,
    ) -> Result<Option<Vec<Edit>>> {
        let mut edits = Vec::new();
        let mut marks=db.prepare("SELECT id,locator_json,quote FROM marks WHERE book_id=? AND locator_json IS NOT NULL AND anchor_state='anchored'")?;
        let mut rows = marks.query([book])?;
        while let Some(row) = rows.next()? {
            let Ok(mut v) = serde_json::from_str::<V>(row.get_ref(1)?.as_str()?) else {
                continue;
            };
            if coord(&v, "chapterIndex") != Some(index) || coord(&v, "paragraphIndex").is_none() {
                continue;
            }
            let mut quote = row
                .get::<_, Option<String>>(2)?
                .unwrap_or_else(|| v["exact"].as_str().unwrap_or_default().into());
            if self.mark(&mut v, &mut quote).is_none() {
                return Ok(None);
            }
            edits.push(Edit::Mark(row.get(0)?, v, quote));
        }
        let mut bookmarks=db.prepare("SELECT b.id,l.value_json,b.chapter_key FROM bookmarks b LEFT JOIN preferences l
            ON l.target_kind='book' AND l.target_id=b.book_id AND l.key='bookmark.locator:'||b.id WHERE b.book_id=? AND b.chapter_index=?")?;
        let mut rows = bookmarks.query(params![book, index])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let mut v = row
                .get::<_, Option<String>>(1)?
                .and_then(|s| serde_json::from_str::<V>(&s).ok())
                .unwrap_or_default();
            if coord(&v, "paragraphIndex").is_none() {
                let mut parts = id.splitn(4, ':');
                let (Some("rb"), Some(p), Some(o), Some(_)) =
                    (parts.next(), parts.next(), parts.next(), parts.next())
                else {
                    continue;
                };
                let (Ok(p), Ok(o)) = (p.parse::<usize>(), o.parse::<usize>()) else {
                    continue;
                };
                v = json!({"paragraphIndex":p,"offsetUtf16":o});
            }
            v["chapterIndex"] = json!(index);
            v["chapterKey"] = json!(row.get::<_, String>(2)?);
            if self.move_point(&mut v).is_none() {
                return Ok(None);
            }
            edits.push(Edit::Bookmark(id, v));
        }
        if let Some(pair) = db
            .query_row(
                "SELECT current_locator,furthest_locator FROM reading_progress WHERE book_id=?",
                [book],
                |r| Ok([r.get::<_, Option<String>>(0)?, r.get(1)?]),
            )
            .optional()?
        {
            for (i, s) in pair.iter().enumerate() {
                let Some(mut v) = s.as_ref().and_then(|s| serde_json::from_str::<V>(s).ok()) else {
                    continue;
                };
                if coord(&v, "chapterIndex") != Some(index) || coord(&v, "paragraphIndex").is_none()
                {
                    continue;
                }
                if v["chapterKey"].is_null() {
                    v["chapterKey"] = json!(key);
                }
                if self.move_point(&mut v).is_none() {
                    return Ok(None);
                }
                edits.push(Edit::Progress(i == 1, v));
            }
        }
        Ok(Some(edits))
    }
}
