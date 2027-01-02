//! Mobile v3 reading-semantics.ts. Wire contentVersion is chapter-local.
//! Access is always checked against the enclosing book's contentRevision.
use super::*;
use ps_importer::{EPUB_CLASSIFIER_VERSION, EPUB_CONTENT_VERSION, EPUB_SEMANTIC_VERSION};
use rusqlite::{Connection, Transaction};
use sha2::{Digest, Sha256};

pub(super) const VERSION: u64 = 1;
const LEGACY: &str = "这本共读书缺少新版注释和索引数据。已保留可用原注，书源更新后可重新下载。";
const MISSING: &str = "部分原注缺少正文或定位信息。已保留原注，可在书源更新后重新下载。";

pub(super) fn current_versions(value: &V) -> bool {
    value["contentVersion"] == EPUB_CONTENT_VERSION
        && value["semanticVersion"] == EPUB_SEMANTIC_VERSION
        && value["classifierVersion"] == EPUB_CLASSIFIER_VERSION
}

// Both download endpoints normalize the outer identity before staging a chapter.
// A pre-B02 server may omit semantics, but a broken B02 payload is not legacy.
pub(super) fn validate_chapter(
    ch: &V,
    book: &str,
    revision: u64,
    index: u64,
) -> Result<Option<u64>> {
    ensure!(
        ch["bookRef"] == book && ch["contentRevision"] == revision && ch["chapterIndex"] == index,
        "chapter identity"
    );
    ensure!(
        ch["sanitizedHtml"].is_string()
            && ch["title"].is_string()
            && ch["mediaRefs"]
                .as_array()
                .is_some_and(|refs| refs.iter().all(V::is_string)),
        "chapter content"
    );
    let Some(s) = ch.get("semantics") else {
        return Ok(None);
    };
    ensure!(
        s["version"] == VERSION && current_versions(s) && s["indexEntries"].is_array(),
        "incompatible reading semantics"
    );
    let generation = s
        .get("semanticGeneration")
        .map(|g| g.as_u64().context("semantic generation"))
        .transpose()?;
    let refs = s["inlineRefs"].as_array().context("inline references")?;
    let bodies = s["annotationBodies"]
        .as_object()
        .context("annotation bodies")?;
    let images = s["imageOccurrences"]
        .as_array()
        .context("image occurrences")?;
    for item in refs.iter().chain(bodies.values()).chain(images) {
        for key in ["contentVersion", "semanticVersion", "classifierVersion"] {
            ensure!(
                item.get(key).is_none_or(|v| v == &s[key]),
                "semantic version mismatch"
            );
        }
    }
    for image in images {
        image_slot(image, false)?;
    }
    for source in refs.iter().chain(
        bodies
            .values()
            .filter_map(|b| b["backlinks"].as_array())
            .flatten(),
    ) {
        if let Some(g) = source.get("semanticGeneration") {
            ensure!(
                g.is_u64() && generation.is_none_or(|expected| g == expected),
                "stale semantic source"
            );
        }
    }
    Ok(generation)
}

// B02 has no kind. Keep the role and interaction separate from the older
// SQLite layout vocabulary (in particular, ornament is not a valid kind).
fn image_slot(image: &V, fixed: bool) -> Result<(&str, &str)> {
    ensure!(image.get("kind").is_none(), "unexpected image kind");
    ensure!(
        image["classifierVersion"] == EPUB_CLASSIFIER_VERSION,
        "image classifier"
    );
    let placement = image.get("placement");
    ensure!(
        placement.is_none_or(|p| p == "inline" || p == "block"),
        "image placement"
    );
    let semantic = text(image, "semantic")?;
    let kind = match (semantic, text(image, "action")?) {
        ("glyph", "none") => "glyph",
        ("note-marker" | "note-icon", "annotation") => return Ok(("note-marker", "note-icon")),
        ("formula", "preview" | "zoom") => "formula",
        ("ornament", "none" | "preview" | "zoom") => {
            if image["placement"] == "block" {
                "illustration"
            } else {
                "inline"
            }
        }
        ("illustration", "preview" | "zoom") => {
            if fixed {
                "fixed-page"
            } else if image["placement"] == "inline" {
                "inline"
            } else {
                "illustration"
            }
        }
        _ => anyhow::bail!("image role or action"),
    };
    Ok((semantic, kind))
}

fn optional_json(v: &V) -> Option<String> {
    (!v.is_null()).then(|| v.to_string())
}

fn position(v: &V) -> Result<usize> {
    Ok(usize::try_from(v.as_u64().context("semantic position")?)?)
}

fn boundary(line: &str, offset: usize) -> bool {
    offset == 0
        || line
            .encode_utf16()
            .nth(offset - 1)
            .is_some_and(|unit| !(0xd800..=0xdbff).contains(&unit))
}

fn valid_label(line: &str, start: usize, end: usize, label: &str) -> bool {
    start < end
        && boundary(line, start)
        && boundary(line, end)
        && line
            .encode_utf16()
            .skip(start)
            .take(end - start)
            .eq(label.encode_utf16())
}

// Never infer destinations from printed labels or neighbouring chapter text.
// The account spine has always used "{book}-{ordinal}" as its public key.
fn destination(book: &str, count: usize, target: &V) -> Result<Option<String>> {
    if target.is_null() || target["type"] == "auxiliary" {
        return Ok(None);
    }
    let ordinal = position(&target["chapterIndex"])?;
    ensure!(
        ordinal < count && target["chapterKey"].is_string(),
        "semantic target"
    );
    Ok(Some(format!("{book}-{ordinal}")))
}

fn choices(book: &str, count: usize, value: &V) -> Result<Option<String>> {
    let Some(mut items) = value.as_array().cloned() else {
        return Ok(None);
    };
    for item in &mut items {
        if let Some(key) = destination(book, count, &item["target"])? {
            item["target"]["chapterKey"] = json!(key);
        }
    }
    Ok(Some(serde_json::to_string(&items)?))
}

// Existing v5 account databases have no columns for these B02 fields.
// Keep them on the definition so generation changes and takedowns are atomic.
fn ensure_definition_columns(tx: &Transaction<'_>) -> Result<()> {
    let mut info = tx.prepare("SELECT name FROM pragma_table_info('epub_definitions')")?;
    let columns = info
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<HashSet<String>>>()?;
    for name in [
        "definition_location_json",
        "backlinks_json",
        "paragraphs_json",
        "completeness",
        "missing_reason",
    ] {
        if !columns.contains(name) {
            tx.execute(
                &format!("ALTER TABLE epub_definitions ADD COLUMN {name} TEXT"),
                [],
            )?;
        }
    }
    Ok(())
}

struct Publication<'a> {
    db: &'a Connection,
    book: &'a str,
    generation: u64,
    count: usize,
}

impl Publication<'_> {
    fn backlinks(&self, body: &V) -> Result<Option<String>> {
        let Some(value) = body.get("backlinks") else {
            return Ok(None);
        };
        let mut links = value.as_array().context("backlinks")?.clone();
        for link in &mut links {
            let key = destination(self.book, self.count, link)?.context("backlink chapter")?;
            link["chapterKey"] = json!(key);
            if link.get("semanticGeneration").is_some() {
                link["semanticGeneration"] = json!(self.generation);
            }
        }
        Ok(Some(serde_json::to_string(&links)?))
    }

    fn definition(&self, id: &str, body: &V) -> Result<()> {
        ensure!(body["id"] == id && !id.is_empty(), "annotation identity");
        let target = &body["target"];
        let key = destination(self.book, self.count, target)?;
        let image = &body["image"];
        let paragraphs = optional_json(&body["paragraphs"]);
        let backlinks = self.backlinks(body)?;
        let location = if let Some(range) = body.get("definitionLocation") {
            let owner = destination(self.book, self.count, range)?.context("definition owner")?;
            let start = (
                position(&range["startParagraphIndex"])?,
                position(&range["startUtf16"])?,
            );
            let end = (
                position(&range["endParagraphIndex"])?,
                position(&range["endUtf16"])?,
            );
            ensure!(start <= end, "reversed definition range");
            Some(
                json!({"chapterKey":owner,"chapterIndex":range["chapterIndex"],
                "startParagraphIndex":start.0,"startUtf16":start.1,
                "endParagraphIndex":end.0,"endUtf16":end.1})
                .to_string(),
            )
        } else {
            None
        };
        let reason = body["missingReason"].as_str();
        let completeness = body["completeness"].as_str();
        let hidden = body["hasHeimu"] == true
            || text(body, "body")?.contains("[黑幕]")
            || body["paragraphs"].as_array().is_some_and(|items| {
                items.iter().any(|p| {
                    p["hasHeimu"] == true
                        || p["text"].as_str().is_some_and(|s| s.contains("[黑幕]"))
                })
            });
        let inserted = self.db.prepare_cached(
            "INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,fragment,kind,
             body_text,body_runs_json,truncated,target_chapter_key,target_chapter,target_paragraph,
             target_offset_utf16,preview_kind,printed_page_label,image_occurrence,image_alt,image_caption,
             candidates_json,has_heimu,backlinks_json,paragraphs_json,completeness,missing_reason,definition_location_json)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(book_id,generation,definition_id) DO NOTHING"
        )?.execute(params![self.book, self.generation, id,
            target["documentKey"].as_str().or(body["source"].as_str()).unwrap_or(id),
            target["fragment"].as_str(),body["kind"].as_str().unwrap_or("annotation"),
            text(body,"body")?,optional_json(&body["runs"]),body["truncated"]==true,
            key, target["chapterIndex"].as_u64(),target["paragraphIndex"].as_u64(),
            target["startUtf16"].as_u64().or(target["offsetUtf16"].as_u64()),
            body["previewKind"].as_str(),body["printedPageLabel"].as_str(),
            target["occurrence"].as_u64().or(image["occurrence"].as_u64()),
            image["alt"].as_str().or(target["alt"].as_str()),
            image["caption"].as_str().or(target["caption"].as_str()),
            choices(self.book,self.count,&body["candidates"])?,hidden,backlinks,paragraphs,completeness,reason,location])?;
        if inserted == 0 {
            // Repeated references may share one definition, never borrow a
            // different chapter's definition just because its id collided.
            ensure!(
                self.db.query_row(
                    "SELECT body_text=? AND target_chapter_key IS ? AND target_paragraph IS ?
                 AND has_heimu=? AND backlinks_json IS ? AND paragraphs_json IS ?
                 AND completeness IS ? AND missing_reason IS ? AND definition_location_json IS ?
                 FROM epub_definitions WHERE book_id=? AND generation=? AND definition_id=?",
                    params![
                        text(body, "body")?,
                        key,
                        target["paragraphIndex"].as_u64(),
                        hidden,
                        backlinks,
                        paragraphs,
                        completeness,
                        reason,
                        location,
                        self.book,
                        self.generation,
                        id
                    ],
                    |r| r.get::<_, bool>(0)
                )?,
                "conflicting annotation"
            );
        }
        Ok(())
    }

    fn images(&self, spine: &str, chapter: &V, lines: &[String], fixed: bool) -> Result<()> {
        let media = chapter["mediaRefs"]
            .as_array()
            .context("media")?
            .iter()
            .enumerate()
            .map(|(i, m)| Ok((m.as_str().context("media ref")?, i)))
            .collect::<Result<HashMap<_, _>>>()?;
        for image in chapter["semantics"]["imageOccurrences"]
            .as_array()
            .context("occurrences")?
        {
            let (semantic, kind) = image_slot(image, fixed)?;
            let n = *media
                .get(text(image, "mediaRef")?)
                .context("unknown occurrence media")?;
            let paragraph = position(&image["paragraphIndex"])?;
            let line = lines.get(paragraph).context("image paragraph")?;
            let offset = image["offsetUtf16"].as_u64();
            if let Some(offset) = offset {
                ensure!(boundary(line, usize::try_from(offset)?), "image boundary");
            }
            self.db
                .prepare_cached(
                    "INSERT INTO spine_images(spine_id,ordinal,href,width,height) VALUES(?,?,?,?,?)
                 ON CONFLICT(spine_id,ordinal) DO NOTHING",
                )?
                .execute(params![
                    spine,
                    n,
                    format!("psimg:{n}"),
                    image["width"].as_u64(),
                    image["height"].as_u64()
                ])?;
            self.db.prepare_cached(
                "INSERT INTO spine_image_slots(spine_id,occurrence,image_ordinal,paragraph_index,offset_utf16,
                 kind,alt,semantic,placement,action,target_ref_id,classifier_version) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
            )?.execute(params![spine,position(&image["occurrence"])?,n,paragraph,offset,kind,
                if image["hasHeimu"]==true { "[黑幕]" } else {image["alt"].as_str().unwrap_or("")},
                semantic,image["placement"].as_str(),text(image,"action")?,image["targetRefId"].as_str(),EPUB_CLASSIFIER_VERSION])?;
        }
        Ok(())
    }

    fn link(
        &self,
        chapter: usize,
        lines: &[String],
        ordinal: usize,
        r: &V,
        body: &V,
    ) -> Result<bool> {
        let anchor = &r["anchor"];
        let paragraph = position(&r["paragraphIndex"])?;
        let line = lines.get(paragraph).context("reference paragraph")?;
        let source = text(anchor, "type")?;
        let label = text(anchor, "label")?;
        let spine = format!("{}-{chapter}", self.book);
        let start = match source {
            "text" => {
                let start = position(&anchor["startUtf16"])?;
                ensure!(
                    valid_label(line, start, position(&anchor["endUtf16"])?, label),
                    "reference label"
                );
                Some(start)
            }
            "point" => Some(position(&anchor["offsetUtf16"])?),
            "image" => {
                let offset = self.db.prepare_cached(
                    "SELECT offset_utf16 FROM spine_image_slots WHERE spine_id=? AND paragraph_index=? AND occurrence=?"
                )?.query_row(params![spine, paragraph, position(&anchor["occurrence"])?],|r|r.get::<_,Option<usize>>(0))?;
                if let Some(value) = anchor["offsetUtf16"].as_u64() {
                    ensure!(Some(usize::try_from(value)?) == offset, "image anchor");
                }
                offset
            }
            _ => anyhow::bail!("unknown anchor"),
        };
        ensure!(
            start.is_none_or(|offset| boundary(line, offset)),
            "reference boundary"
        );
        let channel = text(r, "channel")?;
        let missing = channel == "annotation" && body.is_null();
        let field = |name: &str| r.get(name).unwrap_or(&body[name]);
        let target = field("target");
        let key = destination(self.book, self.count, target)?;
        let def = body["id"].as_str();
        let range = field("sourceRange");
        let preview = if missing {
            Some("unavailable")
        } else {
            field("previewKind").as_str()
        };
        self.db.prepare_cached(
            "INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
             ordinal,channel,kind,series_key,definition_id,source_kind,start_utf16,end_utf16,image_occurrence,
             label,presentation,group_id,target_document_key,target_fragment,target_chapter_key,target_chapter,
             target_paragraph,target_offset_utf16,target_occurrence,target_start_utf16,target_end_utf16,
             printed_page_label,preview_kind,source_range_start,source_range_end,original_kind,candidates_json)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        )?.execute(params![self.book,self.generation,text(r,"id")?,spine,chapter,paragraph,ordinal,channel,
            text(r,"kind")?,r["seriesKey"].as_str(),def,source,start,anchor["endUtf16"].as_u64(),
            anchor["occurrence"].as_u64(),label,r["presentation"].as_str(),r["groupId"].as_str(),
            target["documentKey"].as_str().or(body["source"].as_str()).or(def).unwrap_or(""),
            target["fragment"].as_str(),key,target["chapterIndex"].as_u64(),target["paragraphIndex"].as_u64(),
            target["startUtf16"].as_u64().or(target["offsetUtf16"].as_u64()),
            target["occurrence"].as_u64().or(r["targetOccurrence"].as_u64()),
            target["startUtf16"].as_u64(),target["endUtf16"].as_u64(),
            field("printedPageLabel").as_str(),preview,range["startUtf16"].as_u64(),range["endUtf16"].as_u64(),
            r["originalKind"].as_str(),choices(self.book,self.count,field("candidates"))?])?;
        Ok(missing || preview == Some("unavailable"))
    }

    fn entries(
        &self,
        chapter: usize,
        entries: &[V],
        depth: usize,
        order: &mut usize,
    ) -> Result<()> {
        ensure!(depth <= 32, "nested index");
        for entry in entries {
            let pages = entry["pages"].as_array().context("index pages")?;
            let term = if entry["hasHeimu"] == true {
                "[黑幕]"
            } else {
                text(entry, "term")?
            };
            let term = format!("{}{}", "—".repeat(depth), term.trim_start_matches('—'));
            for i in 0..pages.len().max(1) {
                let page = pages.get(i).unwrap_or(&V::Null);
                let id = text(entry, "id")?;
                let printed = page["printedPageLabel"].as_str();
                // The reader joins pages to validated links by id. Never join on a printed number alone.
                let link: Option<String> = self
                    .db
                    .prepare_cached(
                        "SELECT CASE WHEN count(*)=1 THEN min(link_id) END FROM epub_links
                     WHERE book_id=?1 AND generation=?2 AND chapter_index=?3
                     AND (?4 IS NULL OR paragraph_index=?4) AND (link_id=?5 OR definition_id=?6)
                     AND (printed_page_label IS NULL OR printed_page_label=?7)
                     AND NOT EXISTS (SELECT 1 FROM epub_index_entries i WHERE i.book_id=?1
                         AND i.generation=?2 AND i.entry_id=epub_links.link_id)",
                    )?
                    .query_row(
                        params![
                            self.book,
                            self.generation,
                            chapter,
                            entry["paragraphIndex"].as_u64(),
                            id,
                            page["definitionId"].as_str(),
                            printed
                        ],
                        |r| r.get(0),
                    )?;
                let key = link.unwrap_or_else(|| {
                    if i == 0 {
                        id.to_owned()
                    } else {
                        format!("{id}:{i}")
                    }
                });
                let target = &page["target"];
                let other = entry["seeAlso"][0].as_str().map(|s| format!("另见：{s}"));
                self.db.prepare_cached(
                    "INSERT INTO epub_index_entries(book_id,generation,entry_id,chapter_index,term,printed_label,
                     target_chapter_key,target_chapter,target_paragraph,target_offset_utf16,target_occurrence,
                     source_start_utf16,source_end_utf16,context_excerpt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
                )?.execute(params![self.book,self.generation,key,chapter,term,printed,
                    destination(self.book,self.count,target)?,target["chapterIndex"].as_u64(),
                    target["paragraphIndex"].as_u64(),target["startUtf16"].as_u64(),target["occurrence"].as_u64(),
                    *order,*order,other])?;
                *order += 1;
            }
            if let Some(children) = entry["subentries"].as_array() {
                self.entries(chapter, children, depth + 1, order)?;
            }
        }
        Ok(())
    }
}

pub(super) fn rebuild(
    tx: &Transaction<'_>,
    book: &str,
    revision: u64,
    chapters: &[V],
    presentation: &str,
    check: impl Fn() -> Result<()>,
) -> Result<Option<&'static str>> {
    ensure!(!chapters.is_empty(), "empty download");
    let comic = presentation == "comic";
    let (previous, previous_version): (u64, i64) = tx.query_row(
        "SELECT semantic_generation,semantic_version FROM local_books WHERE id=? AND source_kind='reading_book'
         AND status<>'taken_down' AND enrolled=1",
        [book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let remote_generation = chapters
        .iter()
        .find_map(|ch| ch["semantics"]["semanticGeneration"].as_u64());
    let generation = previous
        .checked_add(1)
        .context("semantic generation")?
        .max(remote_generation.unwrap_or(0));
    let publication = Publication {
        db: tx,
        book,
        generation,
        count: chapters.len(),
    };
    if chapters.iter().any(|ch| ch.get("semantics").is_some()) {
        ensure_definition_columns(tx)?;
    }
    let mut notice = None;
    let mut active_version = 0;
    let mut retained_chapters = Vec::new();
    tx.execute(
        "DELETE FROM spine_items WHERE book_id=? AND ordinal>=?",
        params![book, chapters.len()],
    )?;
    tx.execute(
        "DELETE FROM epub_index_entries WHERE book_id=? AND chapter_index>=?",
        params![book, chapters.len()],
    )?;
    for (index, ch) in chapters.iter().enumerate() {
        check()?;
        ensure!(
            validate_chapter(ch, book, revision, index as u64 + 1)?
                .is_none_or(|stamp| Some(stamp) == remote_generation),
            "mixed semantic generation"
        );
        let s = &ch["semantics"];
        let current = !s.is_null();
        let spine = format!("{book}-{index}");
        let title = text(ch, "title")?;
        let html = co_reading_html(ch)?;
        let lines = reader::plain(&html);
        let digest = format!(
            "{:x}",
            Sha256::new()
                .chain_update(html.as_bytes())
                .chain_update(ch["mediaRefs"].to_string())
                .finalize()
        );
        let same = tx.prepare_cached(
            "SELECT content_revision=? AND content_digest IS ? FROM spine_items WHERE id=? AND book_id=?"
        )?.query_row(params![revision,digest,spine,book], |r|r.get::<_,bool>(0)).optional()?.unwrap_or(false);
        let retain = !current && same && previous != 0;
        if !current {
            notice = Some(LEGACY);
        }
        let version = s["contentVersion"]
            .as_u64()
            .filter(|_| current)
            .unwrap_or(1);
        let changed = tx.prepare_cached(
            "INSERT INTO spine_items(id,book_id,ordinal,kind,title,href,stable_chapter_key,fts_rowid,
             content_revision,content_digest,title_meta_json)
             VALUES(?1,?2,?3,?4,?5,?1,?1,?3+1,?6,?7,?8)
             ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,title=excluded.title,title_meta_json=excluded.title_meta_json,
             content_revision=excluded.content_revision,content_digest=excluded.content_digest,asset_id=NULL
             WHERE spine_items.book_id=excluded.book_id AND spine_items.ordinal=excluded.ordinal"
        )?.execute(params![spine,book,index,if comic {"comic_page"} else {"chapter"},title,revision,digest,
            ps_db::title_metadata(title,index,"directory").to_string()])?;
        ensure!(changed == 1, "chapter identity");
        ps_db::content::write_chapter_content(tx, &spine, &lines, Some(&html))?;
        ps_db::index_chapter(tx, book, index, &lines)?;
        if retain {
            retained_chapters.push(index);
            active_version = active_version.max(previous_version);
            continue;
        }
        tx.execute(
            "UPDATE spine_items SET content_version=? WHERE id=?",
            params![version, spine],
        )?;
        tx.execute("DELETE FROM spine_images WHERE spine_id=?", [&spine])?;
        tx.execute(
            "DELETE FROM epub_links WHERE book_id=? AND chapter_index=?",
            params![book, index],
        )?;
        tx.execute(
            "DELETE FROM epub_index_entries WHERE book_id=? AND chapter_index=?",
            params![book, index],
        )?;
        if !current {
            continue;
        }
        active_version = EPUB_SEMANTIC_VERSION;
        publication.images(&spine, ch, &lines, comic || presentation == "fixed")?;
        let bodies = s["annotationBodies"]
            .as_object()
            .context("annotation bodies")?;
        for (id, body) in bodies {
            publication.definition(id, body)?;
            if body["missingReason"].is_string() {
                notice.get_or_insert(MISSING);
            }
        }
        for (ordinal, r) in s["inlineRefs"]
            .as_array()
            .context("references")?
            .iter()
            .enumerate()
        {
            let body = r["definitionId"]
                .as_str()
                .and_then(|id| bodies.get(id))
                .unwrap_or(&V::Null);
            if publication.link(index, &lines, ordinal, r, body)? {
                notice.get_or_insert(MISSING);
            }
        }
        publication.entries(
            index,
            s["indexEntries"].as_array().context("index")?,
            0,
            &mut 0,
        )?;
    }
    // An uncited note has no epub_links row. Keep it only when its owning
    // chapter was reused with the same revision and content digest.
    tx.execute("DELETE FROM epub_definitions WHERE book_id=?1 AND generation<>?2
        AND (generation<>?3 OR kind NOT IN ('endnote','footnote','annotation')
             OR target_chapter IS NULL OR target_chapter NOT IN (SELECT value FROM json_each(?4)))
        AND NOT EXISTS(SELECT 1 FROM epub_links l WHERE l.book_id=?1
        AND l.generation=epub_definitions.generation AND l.definition_id=epub_definitions.definition_id)",
        params![book, generation, previous, serde_json::to_string(&retained_chapters)?])?;
    if previous != 0 {
        tx.execute_batch("PRAGMA defer_foreign_keys=ON")?;
        // Move links first: deleting a superseded definition while it still
        // owns retained links would cascade-delete those links as well.
        for table in ["epub_links", "epub_index_entries"] {
            tx.execute(
                &format!("UPDATE {table} SET generation=? WHERE book_id=? AND generation=?"),
                params![generation, book, previous],
            )?;
        }
        tx.execute(
            "DELETE FROM epub_definitions WHERE book_id=?1 AND generation=?2
             AND EXISTS(SELECT 1 FROM epub_definitions current WHERE current.book_id=?1
               AND current.generation=?3 AND current.definition_id=epub_definitions.definition_id)",
            params![book, previous, generation],
        )?;
        tx.execute(
            "UPDATE epub_definitions SET generation=? WHERE book_id=? AND generation=?",
            params![generation, book, previous],
        )?;
    }
    tx.execute(
        "UPDATE local_books SET semantic_version=?,semantic_generation=? WHERE id=?",
        params![
            active_version,
            if active_version != 0 { generation } else { 0 },
            book
        ],
    )?;
    Ok(notice)
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    fn account() -> Result<(tempfile::TempDir, Client)> {
        let dir = tempfile::tempdir()?;
        let library = ps_db::Library::open(dir.path(), "reader")?;
        let c = Client {
            personal: library.personal,
            account: Some(library.account),
            vault: ps_keystore::native::SystemStore,
            root: dir.path().to_owned(),
            host: Default::default(),
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: false,
        };
        c.account.as_ref().unwrap().db.execute_batch(
            "INSERT INTO local_books(id,remote_ref,source_kind,stable_identity,title,format,created_at,enrolled)
             VALUES('b','b','reading_book','reading:slug','Book','EPUB',1,1);",
        )?;
        Ok((dir, c))
    }

    fn old() -> V {
        json!({"bookRef":"b","contentRevision":1,"chapterIndex":1,"title":"序","sanitizedHtml":"<p>𠮷①</p>","mediaRefs":[]})
    }

    fn chapter() -> V {
        let mut ch = old();
        ch["mediaRefs"] = json!(["art"]);
        // B02 identifies slots by occurrence, even when all roles reuse one asset.
        let img = r#"<img src="/api/mobile/reading/media?mediaRef=art">"#;
        ch["sanitizedHtml"] = json!(format!("<p>𠮷{img}①{img}{img}{img}</p><p>{img}</p>"));
        ch["semantics"] = json!({
            "version":1,"contentVersion":5,"semanticVersion":EPUB_SEMANTIC_VERSION,"classifierVersion":EPUB_CLASSIFIER_VERSION,"semanticGeneration":9,
            "inlineRefs":[{"id":"link","paragraphIndex":0,"kind":"index","channel":"annotation",
              "anchor":{"type":"text","label":"①","startUtf16":2,"endUtf16":3},
              "definitionId":"note","printedPageLabel":"iv","previewKind":"excerpt"},
              {"id":"marker","paragraphIndex":0,"kind":"footnote","channel":"annotation",
               "anchor":{"type":"image","label":"注","occurrence":1,"offsetUtf16":3},
               "definitionId":"foot","presentation":"icon","previewKind":"definition"}],
            "annotationBodies":{"foot":{"id":"foot","body":"图注","previewKind":"definition"},
              "note":{"id":"note","body":"原注","previewKind":"excerpt",
              "printedPageLabel":"iv","target":{"type":"text","chapterIndex":0,"chapterKey":"chapter-1","paragraphIndex":0,"startUtf16":0}}},
            "indexEntries":[{"id":"entry","term":"甲","paragraphIndex":0,
              "pages":[{"printedPageLabel":"iv","definitionId":"note"}]}],
            "imageOccurrences":[
              {"occurrence":0,"mediaRef":"art","semantic":"glyph","action":"none","classifierVersion":EPUB_CLASSIFIER_VERSION,
               "paragraphIndex":0,"placement":"inline","offsetUtf16":2},
              {"occurrence":1,"mediaRef":"art","semantic":"note-marker","action":"annotation","classifierVersion":EPUB_CLASSIFIER_VERSION,
               "paragraphIndex":0,"placement":"inline","offsetUtf16":3,"targetRefId":"marker"},
              {"occurrence":2,"mediaRef":"art","semantic":"formula","action":"preview","classifierVersion":EPUB_CLASSIFIER_VERSION,
               "paragraphIndex":0,"placement":"inline","offsetUtf16":3},
              {"occurrence":3,"mediaRef":"art","semantic":"ornament","action":"none","classifierVersion":EPUB_CLASSIFIER_VERSION,
               "paragraphIndex":0,"placement":"inline","offsetUtf16":3},
              {"occurrence":4,"mediaRef":"art","semantic":"illustration","action":"zoom","classifierVersion":EPUB_CLASSIFIER_VERSION,
               "paragraphIndex":1,"placement":"block","offsetUtf16":null}
            ]
        });
        ch
    }

    fn save(c: &Client, chapters: &[V]) -> Result<Option<&'static str>> {
        let db = &c.account.as_ref().unwrap().db;
        let tx = db.unchecked_transaction()?;
        let notice = rebuild(&tx, "b", 1, chapters, "prose", || Ok(()))?;
        tx.commit()?;
        Ok(notice)
    }

    #[test]
    fn downloaded_definition_preserves_both_endpoints_and_local_owner() -> Result<()> {
        let (_dir, mut c) = account()?;
        let mut ch = text_chapter();
        let range = json!({"chapterKey":"chapter-1","chapterIndex":0,
            "startParagraphIndex":2,"startUtf16":4,"endParagraphIndex":4,"endUtf16":1});
        ch["semantics"]["annotationBodies"]["note"]["definitionLocation"] = range.clone();
        save(&c, &[ch])?;
        let view = c.load_window("b", &json!({"mode":"open"}))?;
        let mut expected = range;
        expected["chapterKey"] = json!("b-0");
        assert_eq!(
            view["chapters"][0]["annotationBodies"]["note"]["definitionLocation"],
            expected
        );
        Ok(())
    }

    #[test]
    fn partial_rebuild_keeps_uncited_notes_only_for_unchanged_legacy_chapters() -> Result<()> {
        let (_dir, mut c) = account()?;
        let mut ch = text_chapter();
        ch["semantics"]["inlineRefs"] = json!([]);
        ch["semantics"]["indexEntries"] = json!([]);
        ch["semantics"]["annotationBodies"] = json!({
            "end": {"id":"end","kind":"endnote","body":"章末原注","previewKind":"definition",
                "target":{"type":"text","chapterIndex":0,"chapterKey":"chapter-1",
                    "paragraphIndex":0,"startUtf16":0}}
        });
        let mut second = text_chapter();
        second["chapterIndex"] = json!(2);
        save(&c, &[ch, second.clone()])?;
        let open = json!({"mode":"open"});
        let view = c.load_window("b", &open)?;
        assert_eq!(
            view["chapters"][0]["annotationBodies"]["end"]["body"],
            "章末原注"
        );

        second["semantics"]["semanticGeneration"] = json!(10);
        save(&c, &[old(), second.clone()])?;
        let view = c.load_window("b", &open)?;
        assert_eq!(
            view["chapters"][0]["annotationBodies"]["end"]["body"],
            "章末原注"
        );

        let mut changed = old();
        changed["sanitizedHtml"] = json!("<p>修订后的正文</p>");
        save(&c, &[changed, second])?;
        let view = c.load_window("b", &open)?;
        assert!(view["chapters"][0]["annotationBodies"].get("end").is_none());
        Ok(())
    }

    #[test]
    fn partial_web_rebuild_reuses_one_shared_definition_for_retained_links() -> Result<()> {
        let (_dir, c) = account()?;
        let mut second = text_chapter();
        second["chapterIndex"] = json!(2);
        second["semantics"]["indexEntries"] = json!([]);
        second["semantics"]["inlineRefs"][0]["id"] = json!("link2");
        save(&c, &[text_chapter(), second])?;
        let mut legacy = old();
        legacy["chapterIndex"] = json!(2);
        let mut updated = text_chapter();
        updated["semantics"]["semanticGeneration"] = json!(10);
        updated["semantics"]["annotationBodies"]["note"]["body"] = json!("修订原注");
        assert_eq!(save(&c, &[updated, legacy])?, Some(LEGACY));
        let db = &c.account.as_ref().unwrap().db;
        let count: u64 = db.query_row(
            "SELECT count(*) FROM epub_links JOIN epub_definitions
            USING(book_id,generation,definition_id) WHERE body_text='修订原注' AND generation=10",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(count, 2);
        Ok(())
    }

    #[test]
    fn partial_web_rebuild_accepts_legacy_chapters_in_either_order() -> Result<()> {
        for legacy_first in [true, false] {
            let (_dir, c) = account()?;
            let root = tempfile::tempdir()?;
            let mut chapters = [chapter(), old()];
            if legacy_first {
                chapters.reverse();
            }
            chapters[1]["chapterIndex"] = json!(2);
            let mut resume =
                ChapterResume::open(root.path(), "b", "slug", 1, &json!({"chapterCount":2}))?;
            for ch in chapters {
                resume.push(ch)?;
            }
            assert_eq!(resume.generation, Some(9));
            assert_eq!(save(&c, &resume.chapters)?, Some(LEGACY));
            let db = &c.account.as_ref().unwrap().db;
            assert_eq!(db.query_row("SELECT count(*) FROM spine_image_slots JOIN spine_items s ON s.id=spine_id JOIN local_books b ON b.id=s.book_id WHERE b.semantic_generation=9", [], |r| r.get::<_, i64>(0))?, 5);
        }
        Ok(())
    }

    #[test]
    fn legacy_download_preserves_original_bubbles_and_operation_ids() -> Result<()> {
        let (_dir, mut c) = account()?;
        assert_eq!(save(&c, &[old()])?, Some(LEGACY));
        let db = &c.account.as_ref().unwrap().db;
        db.execute_batch(
            "INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16)
             VALUES('b-0','b',0,0,0,'①','旧注',2,3);
             INSERT INTO remote_cache(kind,remote_ref,root_ref,payload_json) VALUES('bubble','reader-note','b','{}');
             INSERT INTO reading_progress(book_id,current_locator,updated_at) VALUES('b','position',1);"
        )?;
        let op = uuid::Uuid::new_v4().to_string();
        db.execute("INSERT INTO sync_outbox(operation_id,channel,root_ref,entity_ref,op,payload_json,state)
                    VALUES(?,'powlshaw','b','reader-note','create','{}','pending')",[&op])?;
        save(&c, &[old()])?;
        assert!(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM remote_cache WHERE remote_ref='reader-note')
            AND EXISTS(SELECT 1 FROM sync_outbox WHERE operation_id=?)
            AND EXISTS(SELECT 1 FROM reading_progress WHERE current_locator='position')",
            [&op],
            |r| r.get::<_, bool>(0)
        )?);
        assert_eq!(
            c.chapters("b", Some(0))?[0]["paragraphs"][0]["footnotes"][0]["body"],
            "旧注"
        );
        Ok(())
    }

    #[test]
    fn comic_download_opens_the_account_image_as_a_fixed_page() -> Result<()> {
        let (_dir, mut c) = account()?;
        let p = c.account.as_ref().unwrap();
        let mut page = chapter();
        page["sanitizedHtml"] =
            json!(r#"<p><img src="/api/mobile/reading/media?mediaRef=art"></p>"#);
        let mut image = page["semantics"]["imageOccurrences"][4].take();
        image["occurrence"] = json!(0);
        image["paragraphIndex"] = json!(0);
        page["semantics"]["inlineRefs"] = json!([]);
        page["semantics"]["annotationBodies"] = json!({});
        page["semantics"]["indexEntries"] = json!([]);
        page["semantics"]["imageOccurrences"] = json!([image]);
        std::fs::create_dir_all(p.dir.join("reading"))?;
        image::RgbaImage::new(1, 1).save(p.dir.join("reading/art.png"))?;
        let tx = p.db.unchecked_transaction()?;
        rebuild(&tx, "b", 1, &[page], "comic", || Ok(()))?;
        tx.execute_batch(
            "INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state,canonical_chapter_slug,origin)
             VALUES('art','b','illustration','reading/art.png',1,'art','image/png','ready','b-0','00000000');
             UPDATE spine_items SET asset_id='art' WHERE id='b-0';",
        )?;
        tx.commit()?;
        assert_eq!(
            p.db.query_row(
                "SELECT kind FROM spine_image_slots WHERE spine_id='b-0'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            "fixed-page"
        );
        let view = c.load_window("b", &json!({"mode":"open"}))?;
        let paragraph = &view["chapters"][0]["paragraphs"][0];
        assert_eq!(paragraph["imageKind"], "fixed-page");
        assert!(paragraph["imageUrl"].is_string());
        Ok(())
    }

    #[test]
    fn b02_image_occurrences_round_trip_through_rebuild() -> Result<()> {
        let (_dir, c) = account()?;
        let wire = chapter();
        assert_eq!(save(&c, std::slice::from_ref(&wire))?, None);
        let db = &c.account.as_ref().unwrap().db;
        let mut stmt = db.prepare(
            "SELECT x.*, i.href, s.content_version, b.semantic_version, b.semantic_generation
             FROM spine_image_slots x JOIN spine_images i ON i.spine_id=x.spine_id AND i.ordinal=x.image_ordinal
             JOIN spine_items s ON s.id=x.spine_id JOIN local_books b ON b.id=s.book_id
             WHERE x.spine_id='b-0' ORDER BY x.occurrence",
        )?;
        let mut rows = stmt.query([])?;
        for (i, kind) in ["glyph", "note-icon", "formula", "inline", "illustration"]
            .iter()
            .enumerate()
        {
            let image = &wire["semantics"]["imageOccurrences"][i];
            let slot = rows.next()?.context("missing image")?;
            assert_eq!(slot.get::<_, String>("href")?, "psimg:0");
            assert_eq!(slot.get::<_, usize>("occurrence")?, i);
            assert_eq!(slot.get::<_, String>("kind")?, *kind);
            for field in ["semantic", "action", "placement"] {
                assert_eq!(slot.get::<_, String>(field)?, image[field]);
            }
            assert_eq!(
                slot.get::<_, Option<String>>("target_ref_id")?.as_deref(),
                image["targetRefId"].as_str()
            );
            assert_eq!(slot.get::<_, u64>("content_version")?, 5);
            assert_eq!(
                slot.get::<_, i64>("semantic_version")?,
                EPUB_SEMANTIC_VERSION
            );
            assert_eq!(
                slot.get::<_, i64>("classifier_version")?,
                EPUB_CLASSIFIER_VERSION
            );
            assert_eq!(slot.get::<_, u64>("semantic_generation")?, 9);
        }
        assert!(rows.next()?.is_none());
        assert_eq!(
            db.query_row(
                "SELECT image_occurrence FROM epub_links WHERE link_id='marker'",
                [],
                |r| r.get::<_, u64>(0)
            )?,
            1
        );
        Ok(())
    }

    fn text_chapter() -> V {
        let mut ch = chapter();
        ch["sanitizedHtml"] = old()["sanitizedHtml"].take();
        ch["mediaRefs"] = json!([]);
        ch["semantics"]["imageOccurrences"] = json!([]);
        ch["semantics"]["inlineRefs"]
            .as_array_mut()
            .unwrap()
            .truncate(1);
        ch["semantics"]["annotationBodies"]
            .as_object_mut()
            .unwrap()
            .remove("foot");
        ch
    }

    #[test]
    fn definition_details_survive_and_conflicts_leave_the_previous_publication_readable()
    -> Result<()> {
        let (_dir, mut c) = account()?;
        let mut ch = text_chapter();
        let note = &mut ch["semantics"]["annotationBodies"]["note"];
        note.as_object_mut().unwrap().remove("target");
        note["previewKind"] = json!("unavailable");
        note["missingReason"] = json!("source_missing");
        note["completeness"] = json!("partial");
        note["paragraphs"] = json!([{"text":"原注","runs":[{"type":"em","text":"原注"}]}]);
        note["backlinks"] = json!([{"refId":"link","chapterKey":"chapter-1","chapterIndex":0,
            "paragraphIndex":0,"anchor":{"type":"text","label":"①","startUtf16":2,"endUtf16":3}}]);
        ch["semantics"]["inlineRefs"][0]["previewKind"] = json!("unavailable");
        assert_eq!(save(&c, std::slice::from_ref(&ch))?, Some(MISSING));
        let db = &c.account.as_ref().unwrap().db;
        let (backlinks, paragraphs, completeness): (String, String, String) = db.query_row(
            "SELECT backlinks_json, paragraphs_json, completeness FROM epub_definitions WHERE definition_id='note'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let backlinks: V = serde_json::from_str(&backlinks)?;
        assert_eq!(backlinks[0]["chapterKey"], "b-0");
        assert_eq!(backlinks[0]["refId"], "link");
        assert_eq!(
            serde_json::from_str::<V>(&paragraphs)?[0]["runs"][0]["text"],
            "原注"
        );
        assert_eq!(completeness, "partial");

        let mut other = ch.clone();
        other["chapterIndex"] = json!(2);
        other["semantics"]["inlineRefs"] = json!([]);
        other["semantics"]["annotationBodies"]["note"]["missingReason"] = json!("target_missing");
        assert!(save(&c, &[ch, other]).is_err());
        let view = c.load_window("b", &json!({"mode":"open"}))?;
        let first = &view["chapters"][0];
        assert_eq!(first["semanticGeneration"], 9);
        assert_eq!(
            first["annotationBodies"]["note"]["missingReason"],
            "source_missing"
        );
        assert_eq!(first["annotationBodies"]["note"]["body"], "原注");
        assert_eq!(
            first["annotationBodies"]["note"]["paragraphs"][0]["runs"][0]["text"],
            "原注"
        );
        assert_eq!(
            first["annotationBodies"]["note"]["backlinks"][0]["chapterKey"],
            "b-0"
        );
        assert_eq!(first["annotationBodies"]["note"]["completeness"], "partial");
        Ok(())
    }

    #[test]
    fn incompatible_download_never_replaces_a_readable_generation() -> Result<()> {
        let (_dir, mut c) = account()?;
        save(&c, &[text_chapter()])?;
        for (name, wrong) in [
            ("version", 2),
            ("contentVersion", 4),
            ("semanticVersion", 2),
            ("classifierVersion", 1),
        ] {
            let mut ch = chapter();
            ch["semantics"][name] = json!(wrong);
            assert!(save(&c, &[ch]).is_err(), "{name}");
        }
        for (name, wrong) in [("bookRef", json!("other")), ("contentRevision", json!(2))] {
            let mut ch = chapter();
            ch[name] = wrong;
            assert!(save(&c, &[ch]).is_err(), "{name}");
        }
        for (name, wrong) in [
            ("classifierVersion", json!(1)),
            ("action", json!("zoom")),
            ("semantic", json!("unknown")),
        ] {
            let mut ch = chapter();
            ch["semantics"]["imageOccurrences"][0][name] = wrong;
            assert!(save(&c, &[ch]).is_err(), "{name}");
        }
        let mut second = text_chapter();
        second["chapterIndex"] = json!(2);
        second["semantics"]["inlineRefs"] = json!([]);
        second["semantics"]["indexEntries"] = json!([]);
        second["semantics"]["semanticGeneration"] = json!(10);
        assert!(save(&c, &[text_chapter(), second]).is_err());
        let view = c.load_window("b", &json!({"mode":"open"}))?;
        assert_eq!(view["chapters"][0]["semanticGeneration"], 9);
        assert_eq!(
            view["chapters"][0]["annotationBodies"]["note"]["body"],
            "原注"
        );
        Ok(())
    }

    #[test]
    fn generation_round_trips_through_reader_and_rolls_back_on_failure() -> Result<()> {
        let (_dir, mut c) = account()?;
        save(&c, &[old()])?;
        assert_eq!(save(&c, &[text_chapter()])?, None);
        let view = c.load_window("b", &json!({"mode":"open"}))?;
        let ch = &view["chapters"][0];
        assert_eq!(ch["contentVersion"], 5);
        assert_eq!(
            ch["semanticGeneration"],
            view["toc"][0]["semanticGeneration"]
        );
        assert_eq!(ch["paragraphs"][0]["inlineRefs"][0]["id"], "link");
        assert_eq!(ch["annotationBodies"]["note"]["body"], "原注");
        assert_eq!(ch["indexEntries"][0]["pages"][0]["definitionId"], "note");
        let mut broken = text_chapter();
        broken["semantics"]["inlineRefs"][0]["anchor"]["startUtf16"] = json!(1);
        assert!(save(&c, &[broken]).is_err());
        assert_eq!(
            c.chapters("b", Some(0))?[0]["semanticGeneration"],
            ch["semanticGeneration"]
        );
        assert_eq!(save(&c, &[old()])?, Some(LEGACY));
        assert_eq!(
            c.chapters("b", Some(0))?[0]["annotationBodies"]["note"]["body"],
            "原注"
        );
        Ok(())
    }

    #[test]
    fn missing_generation_requires_a_live_chapter_and_never_matches_null() -> Result<()> {
        let root = tempfile::tempdir()?;
        let open = || ChapterResume::open(root.path(), "b", "slug", 1, &json!({"chapterCount":2}));
        let mut resume = open()?;
        let mut second = chapter();
        second["chapterIndex"] = json!(2);
        resume.push(chapter())?;
        resume.push(second)?;

        let mut retry = open()?;
        retry.restore()?;
        assert!(retry.chapters.is_empty());
        retry.push(chapter())?;
        retry.restore()?;
        assert_eq!(retry.chapters.len(), 2);

        let mut missing = chapter();
        missing["semantics"]
            .as_object_mut()
            .unwrap()
            .remove("semanticGeneration");
        let mut retry = open()?;
        retry.push(missing)?;
        retry.restore()?;
        assert_eq!(retry.chapters.len(), 1);
        assert!(!retry.dir.join("ch-2.json").exists());
        assert!(!retry.dir.join("meta.json").exists());
        Ok(())
    }

    #[test]
    fn resume_checks_identity_versions_and_digest_even_for_valid_json() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut info = json!({"chapterCount":1,"contentVersion":5,"semanticVersion":EPUB_SEMANTIC_VERSION,
            "classifierVersion":EPUB_CLASSIFIER_VERSION,"semanticGeneration":9});
        let open = |info: &V| ChapterResume::open(root.path(), "b", "slug", 1, info);
        let dir = open(&info)?.dir;
        let path = dir.join("ch-1.json");
        for (field, value) in [
            ("/bookRef", json!("other")),
            ("/contentRevision", json!(2)),
            ("/semantics/version", json!(2)),
            ("/semantics/contentVersion", json!(4)),
            ("/semantics/semanticVersion", json!(2)),
            ("/semantics/classifierVersion", json!(1)),
            ("/semantics/semanticGeneration", V::Null),
            ("/semantics/semanticGeneration", json!(10)),
        ] {
            let mut bad = chapter();
            *bad.pointer_mut(field).unwrap() = value;
            // A valid local digest cannot make a different publication compatible.
            save_resume_chapter(&dir, &bad)?;
            assert!(open(&info)?.chapters.is_empty(), "{field}");
            assert!(!path.exists());
        }
        for field in [
            "/chapter/sanitizedHtml",
            "/chapter/mediaRefs/0",
            "/chapter/semantics/annotationBodies/note/body",
            "/chapterDigest",
        ] {
            save_resume_chapter(&dir, &chapter())?;
            let mut saved: V = serde_json::from_slice(&std::fs::read(&path)?)?;
            *saved.pointer_mut(field).unwrap() = json!("changed");
            write_resume_json(&path, &saved)?;
            assert!(open(&info)?.chapters.is_empty(), "{field}");
            assert!(!path.exists());
        }
        std::fs::write(&path, b"{")?;
        assert!(open(&info)?.chapters.is_empty());
        assert!(!path.exists());
        save_resume_chapter(&dir, &chapter())?;
        info["semanticGeneration"] = json!(10);
        assert!(open(&info)?.chapters.is_empty());
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn resume_keeps_only_the_verified_prefix_and_preserves_the_published_book() -> Result<()> {
        let (_dir, mut c) = account()?;
        save(&c, &[text_chapter()])?;
        let root = c.account.as_ref().unwrap().dir.join(".ps-resume");
        let info = json!({"chapterCount":2,"contentVersion":5,"semanticVersion":EPUB_SEMANTIC_VERSION,
            "classifierVersion":EPUB_CLASSIFIER_VERSION,"semanticGeneration":9});
        let open = || ChapterResume::open(&root, "b", "slug", 1, &info);
        let dir = open()?.dir;
        let first = chapter();
        let mut second = first.clone();
        second["chapterIndex"] = json!(2);
        save_resume_chapter(&dir, &first)?;
        save_resume_chapter(&dir, &second)?;
        assert_eq!(open()?.chapters.len(), 2);
        second["semantics"]["semanticGeneration"] = json!(10);
        save_resume_chapter(&dir, &second)?;
        let restored = open()?;
        assert_eq!(restored.chapters.len(), 1);
        assert_eq!(restored.chapters[0], first);
        assert!(!dir.join("ch-2.json").exists());
        assert_eq!(c.chapters("b", Some(0))?[0]["semanticGeneration"], 9);
        Ok(())
    }

    #[test]
    fn takedown_drops_payload_and_quotes_but_preserves_only_owned_notes() -> Result<()> {
        let (_dir, mut c) = account()?;
        save(&c, &[chapter()])?;
        let p = c.account.as_mut().unwrap();
        p.db.execute_batch(
            "INSERT INTO marks(id,book_id,kind,note,quote,locator_json,owned,updated_at) VALUES
             ('mine','b','note','笔记','正文','{}',1,1), ('other','b','note','批注','正文','{}',0,1);"
        )?;
        let mut resume = ChapterResume::open(
            &p.dir.join(".ps-resume"),
            "b",
            "slug",
            1,
            &json!({"chapterCount":1}),
        )?;
        resume.push(chapter())?;
        let dir = resume.dir;
        assert!(dir.join("ch-1.json").exists());
        p.purge_taken_down_book("b")?;
        assert!(!dir.exists());
        assert!(p.db.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM spine_items)
            AND NOT EXISTS(SELECT 1 FROM epub_definitions) AND NOT EXISTS(SELECT 1 FROM epub_links)
            AND NOT EXISTS(SELECT 1 FROM epub_index_entries) AND (SELECT count(*) FROM marks)=1
            AND EXISTS(SELECT 1 FROM marks WHERE id='mine' AND book_id IS NULL AND quote IS NULL
            AND locator_json IS NULL AND note='笔记' AND visibility='private_self')",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }
}
