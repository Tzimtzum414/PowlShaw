//! Extract before taking a writer lock. Publish the whole generation together,
//! retrying stale WAL snapshots from the read of the user's locators.
use super::*;
use serde_json::{Value as V, json};
use std::{thread, time::Duration};

const CONTENT_VERSION: i64 = 4;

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
    ensure!(prepared.semantic_complete, "could not align EPUB semantics");
    let mut order: Vec<_> = prepared.chapters.iter().enumerate().collect();
    order.sort_by_key(|(index, _)| Some(*index) != first);
    let write = || -> Result<()> {
        let tx = p.db.unchecked_transaction()?;
        verify(&tx)?;
        let sink = Sink::new(&tx, book)?;
        prepared.save_presentation(&sink)?;
        for &(index, ch) in &order {
            let digest = format!("{:x}", Sha256::digest(&ch.html));
            let spine=tx.query_row("SELECT id FROM spine_items WHERE book_id=? AND ordinal=? AND href=? AND kind=?",
                params![book,index,ch.key,if ch.comic{"comic_page"}else{"chapter"}],|r|r.get::<_,String>(0)).context("EPUB spine changed")?;
            let old = ps_db::content::read_chapter_content(&tx, &spine)?;
            let changed = old.paragraphs != ch.lines;
            let edits = if changed {
                Reflow::new(&old.paragraphs, ch)
                    .context("unsafe EPUB reflow")?
                    .plan(&tx, book, index, &ch.key)?
                    .context("unmapped EPUB locators")?
            } else {
                Vec::new()
            };

            if changed || old.html.as_deref() != Some(&ch.html) {
                ps_db::content::write_chapter_content(&tx, &spine, &ch.lines, Some(&ch.html))?;
            }
            tx.execute(
                "UPDATE spine_items SET content_version=?,content_digest=? WHERE id=?",
                params![CONTENT_VERSION, digest, spine],
            )?;
            for edit in edits {
                edit.apply(&tx, book)?;
            }
            if changed {
                tx.execute("INSERT OR REPLACE INTO pending_fts_index(book_id,queued_at,next_ordinal) VALUES(?,unixepoch()*1000,0)",[book])?;
            }
            ch.save_title(&tx, &spine, index)?;
            ch.style(&tx, &spine)?;
            // Identical prose does not imply identical occurrences. Rebuild even
            // v3 illustrations and inline slots with a missing UTF-16 offset.
            ch.bind(&sink, &spine)?;
        }
        ensure!(
            file.metadata()?.modified().ok() == stamp && file.metadata()?.len() == size,
            "source changed during extraction"
        );
        prepared.refresh_notes(&sink)?;
        tx.commit()?;
        Ok(())
    };
    let mut retries = 0;
    loop {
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
    }
    for (index, _) in order {
        committed(index);
    }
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
    removed: Vec<RemovedIcon>,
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
            total += visible_len(s);
            start
        })
        .collect()
}
struct RemovedIcon {
    // Non-whitespace scalar index in the old chapter, not a UTF-16 offset.
    old_pos: usize,
    target: (usize, usize),
}

/// A run of identical markers can contain real text on either side of an icon.
/// Compare the entire run, consuming each DOM point at most once. If only part
/// of an ambiguous run disappeared we cannot safely choose a user's anchor.
fn align_legacy_note_icons(
    old: &[String],
    ch: &Chapter,
    starts: &[usize],
) -> Option<Vec<RemovedIcon>> {
    let mut points = Vec::new();
    for note in &ch.notes {
        if note.image.is_none() && !note.point {
            continue;
        }
        let line = ch.lines.get(note.paragraph)?;
        let cut = byte(line, note.start)?;
        let pos = starts[note.paragraph] + visible_len(&line[..cut]);
        points.push((pos, note.paragraph, note.start));
    }
    points.sort_unstable();
    let mut before = visible(old).peekable();
    let mut after = visible(&ch.lines).peekable();
    let mut removed = Vec::new();
    let mut pos = 0;
    while let Some(c) = before.next() {
        if c != '※' {
            if after.next()? != c {
                return None;
            }
            pos += 1;
            continue;
        }
        let mut count = 1usize;
        while before.next_if_eq(&'※').is_some() {
            count += 1;
        }
        let start = pos;
        while after.next_if_eq(&'※').is_some() {
            count = count.checked_sub(1)?;
            pos += 1;
        }
        if count == 0 {
            continue;
        }
        let left = points.partition_point(|p| p.0 < start);
        let right = points.partition_point(|p| p.0 <= pos);
        if right - left != count {
            return None;
        }
        for &(at, paragraph, offset) in &points[left..right] {
            removed.push(RemovedIcon {
                old_pos: at + removed.len(),
                target: (paragraph, offset),
            });
        }
    }
    after.next().is_none().then_some(removed)
}

fn visible_len(s: &str) -> usize {
    s.chars().filter(|c| !c.is_whitespace()).count()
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

fn in_chapter(v: &V, index: usize, key: &str) -> bool {
    coord(v, "paragraphIndex").is_some()
        && match coord(v, "chapterIndex") {
            Some(i) => i == index,
            None => v["chapterKey"].as_str() == Some(key),
        }
}

impl<'a> Reflow<'a> {
    fn new(old: &'a [String], ch: &'a Chapter) -> Option<Self> {
        let new = &ch.lines;
        if new.is_empty() {
            return None;
        }
        let before = starts(old);
        let after = starts(new);
        let removed = if visible(old).eq(visible(new)) {
            Vec::new()
        } else {
            align_legacy_note_icons(old, ch, &after)?
        };
        // Legacy all-block imports have one empty paragraph per image occurrence.
        // A retained illustration and the following text share a character offset.
        let mut images = HashMap::new();
        let blanks = old.iter().enumerate().filter(|(_, s)| s.is_empty());
        if blanks.clone().count() == ch.slots.len() {
            for ((p, _), (slot, _, _)) in blanks.zip(&ch.slots) {
                images.insert(p, (slot.paragraph, slot.offset_utf16.unwrap_or(0)));
            }
        } else {
            // In mixed imports an inline occurrence has no blank of its own.
            // Keep a retained illustration at its paragraph, not the following
            // text with the same visible index. Require matching boundaries.
            let blocks = ch.slots.iter().filter(|(s, _, _)| s.offset_utf16.is_none());
            if blanks.clone().count() == blocks.clone().count() {
                for ((p, _), (slot, _, _)) in blanks.zip(blocks) {
                    let skipped = removed.partition_point(|icon| icon.old_pos < before[p]);
                    if before[p] - skipped == *after.get(slot.paragraph)? {
                        images.insert(p, (slot.paragraph, 0));
                    }
                }
            }
        }
        Some(Self {
            old,
            new,
            before,
            after,
            images,
            removed,
        })
    }
    fn point(&self, p: usize, offset: usize) -> Option<(usize, usize)> {
        let line = self.old.get(p)?;
        let cut = byte(line, offset)?;
        if let Some(image) = self.images.get(&p) {
            return Some(*image);
        }
        let raw_pos = self.before[p] + visible_len(&line[..cut]);
        let skipped = self.removed.partition_point(|icon| icon.old_pos < raw_pos);
        // Both edges of an old placeholder collapse to the very same DOM
        // point, including when the paragraph now contains only an image.
        if line[cut..].starts_with('※')
            && let Some(icon) = self.removed.get(skipped).filter(|i| i.old_pos == raw_pos)
        {
            return Some(icon.target);
        }
        if line[..cut].ends_with('※') && skipped > 0 {
            let icon = &self.removed[skipped - 1];
            if icon.old_pos + 1 == raw_pos {
                return Some(icon.target);
            }
        }
        let pos = raw_pos - skipped;
        let end = cut == line.len() && cut > 0;
        let target = self
            .after
            .partition_point(|&n| n <= pos - usize::from(end && pos > 0))
            .saturating_sub(1);
        let text = &self.new[target];
        if self.before[p].checked_sub(skipped) == Some(self.after[target]) && line == text {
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
        let paragraph = coord(v, "paragraphIndex")?;
        let (p, o) = self.point(
            paragraph,
            coord(v, "startUtf16")
                .or_else(|| coord(v, "offsetUtf16"))
                .or_else(|| coord(v, "offset"))
                .unwrap_or(0),
        )?;
        if let Some(end) = coord(v, "endUtf16") {
            let (last, end) = self.point(paragraph, end)?;
            if last != p || end < o {
                return None;
            }
            v["endUtf16"] = json!(end);
        }
        v["paragraphIndex"] = json!(p);
        v["offsetUtf16"] = json!(o);
        for k in ["startUtf16", "offset"] {
            if v.get(k).is_some() {
                v[k] = json!(o);
            }
        }
        Some(())
    }

    // Derive a new quote only from an exact old selection. A global search
    // for the old marker could anchor a highlight to unrelated printed text.
    fn mapped_quote<'q>(&self, span: &V, q: &'q str) -> Option<Cow<'q, str>> {
        if self.removed.is_empty() || !q.contains('※') {
            return Some(Cow::Borrowed(q));
        }
        let p = coord(span, "paragraphIndex")?;
        let line = self.old.get(p)?;
        let start = coord(span, "startUtf16")?;
        let cut = byte(line, start)?;
        if !line[cut..].starts_with(q)
            || coord(span, "endUtf16").is_some_and(|end| end != start + q.encode_utf16().count())
        {
            return None;
        }
        let mut pos = self.before[p] + visible_len(&line[..cut]);
        let mut next = self.removed.partition_point(|icon| icon.old_pos < pos);
        let mut text = String::with_capacity(q.len());
        for c in q.chars() {
            if c == '※'
                && self
                    .removed
                    .get(next)
                    .is_some_and(|icon| icon.old_pos == pos)
            {
                next += 1;
            } else {
                text.push(c);
            }
            pos += usize::from(!c.is_whitespace());
        }
        Some(Cow::Owned(text))
    }

    fn range(&self, span: &V, q: &str) -> Option<(usize, usize, usize)> {
        let mapped = self.mapped_quote(span, q)?;
        let q = mapped.as_ref();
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
        if matches!(mapped, Cow::Owned(_)) {
            return None;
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
        if ranges.iter().any(|&(_, a, b)| a < b) {
            ranges.retain(|&(_, a, b)| a < b);
        } else {
            // A note on the icon alone is now a point at the image.
            ranges.truncate(1);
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
        for k in ["offsetUtf16", "offset"] {
            if v.get(k).is_some() {
                v[k] = spans[0]["startUtf16"].clone();
            }
        }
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
            if !in_chapter(&v, index, key) {
                continue;
            }
            v["chapterIndex"] = json!(index);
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
                if !in_chapter(&v, index, key) {
                    continue;
                }
                v["chapterIndex"] = json!(index);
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
