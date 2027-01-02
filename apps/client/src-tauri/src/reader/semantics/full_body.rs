//! Definition reads share the published snapshot, never a chapter window.
use super::*;
use semantics::ReaderDefinitionRange;

const HEIMU: &str = "[黑幕]";

impl Client {
    /// reader_load_window({mode: "annotationBody", definitionId, semanticGeneration,
    /// candidateId?}) returns the text fields of one ReaderAnnotationBody.
    pub(super) fn read_annotation_body(&self, book: &str, request: &V) -> Result<V> {
        let id = text(request, "definitionId")?;
        ensure!(!id.trim().is_empty(), "missing definition");
        let generation = request["semanticGeneration"]
            .as_u64()
            .context("semantic generation")?;
        let p = self.part(book)?;
        let tx = p.db.unchecked_transaction()?;
        // Definition ids (d0, d1, ...) are reused on each rebuild.
        let (current, version): (u64, i64) = tx.query_row(
            "SELECT semantic_generation,semantic_version FROM local_books WHERE id=? AND availability='ready'",
            [book],
            |r| Ok((r.get(0)?,r.get(1)?)),
        )?;
        ensure!(current == generation, "stale annotation");
        let body = if generation > 0 && (1..=ps_importer::EPUB_SEMANTIC_VERSION).contains(&version)
        {
            definition(
                &tx,
                book,
                generation,
                version,
                id,
                request.get("candidateId"),
            )?
        } else {
            None
        };
        let mut result = match body {
            Some(value) => value,
            None => {
                ensure!(request.get("candidateId").is_none(), "missing candidate");
                legacy(&tx, book, id)?
            }
        };
        result["semanticGeneration"] = json!(generation);
        tx.commit()?;
        // Recheck revocation after leaving the read snapshot, as for load_spine.
        self.part(book)?;
        Ok(result)
    }
}

fn response(id: &str, body: &str, truncated: bool, hidden: bool) -> V {
    let hidden = hidden || body.contains(HEIMU);
    let mut value = json!({"id":id, "body":if hidden { HEIMU } else { body },
        "truncated":truncated, "hasHeimu":hidden,
        "completeness":if truncated { "partial" } else { "complete" }});
    if !hidden && body.trim().is_empty() {
        value["previewKind"] = json!("unavailable");
        value["completeness"] = json!("missing");
        value["missingReason"] = json!("definition_missing");
    }
    value
}

struct Target<'a> {
    key: Option<&'a str>,
    chapter: u64,
    paragraph: u64,
    start: u64,
}

fn byte_offset(line: &str, utf16: u64) -> Option<usize> {
    let utf16 = usize::try_from(utf16).ok()?;
    if !positions::is_boundary(line, utf16) {
        return None;
    }
    let mut units = 0;
    for (byte, c) in line.char_indices() {
        if units == utf16 {
            return Some(byte);
        }
        units += c.len_utf16();
    }
    (units == utf16).then_some(line.len())
}

impl Target<'_> {
    fn candidate_range<'r>(
        &self,
        item: &V,
        ranges: &'r [ReaderDefinitionRange],
    ) -> Option<&'r ReaderDefinitionRange> {
        // The importer deduplicates spans across candidates. A choice index
        // is not a range ordinal, and JSON alone can never supply a bound.
        let hint = match item.get("ranges").or_else(|| item.get("definitionRanges")) {
            Some(value) => match value.as_array()?.as_slice() {
                [span] => Some(span),
                [] => None,
                _ => return None,
            },
            None => None,
        };
        let mut matching = ranges.iter().filter(|range| {
            self.key == Some(range.chapter_key.as_str())
                && self.chapter == range.chapter_index
                && match hint {
                    Some(span) => {
                        span["chapterKey"] == range.chapter_key
                            && span["chapterIndex"] == range.chapter_index
                            && span["startParagraphIndex"] == range.start_paragraph_index
                            && span["startUtf16"] == range.start_utf16
                            && span["endParagraphIndex"] == range.end_paragraph_index
                            && span["endUtf16"] == range.end_utf16
                    }
                    None => {
                        self.paragraph == range.start_paragraph_index
                            && self.start == range.start_utf16
                    }
                }
        });
        let range = matching.next()?;
        matching.next().is_none().then_some(range)
    }

    // A point target can only check concealment. It never authorizes text.
    fn read(
        &self,
        db: &rusqlite::Connection,
        book: &str,
        (last, end): (u64, u64),
    ) -> Result<Option<String>> {
        if (last, end) < (self.paragraph, self.start) {
            return Ok(None);
        }
        let mut query = db.prepare_cached(
                "WITH target AS MATERIALIZED (
                SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) AS lines
                FROM spine_items WHERE book_id=?1 AND ordinal=?2 AND kind='chapter'
                  AND (?3 IS NULL OR coalesce(stable_chapter_key,href)=?3)
             ) SELECT j.key,j.value FROM target,json_each(CASE WHEN json_valid(lines) THEN lines END) j
               WHERE j.key BETWEEN ?4 AND ?5 AND j.type='text' ORDER BY j.key",
            )?;
        let mut rows = query.query(params![book, self.chapter, self.key, self.paragraph, last])?;
        let mut body = String::new();
        for paragraph in self.paragraph..=last {
            let Some(row) = rows.next()? else {
                return Ok(None);
            };
            if row.get::<_, u64>(0)? != paragraph {
                return Ok(None);
            }
            if paragraph == last && paragraph != self.paragraph && end == 0 {
                // The separator is inside the span, the next paragraph is not.
                body.push_str("\n\n");
                break;
            }
            let line = row.get_ref(1)?.as_str()?;
            if line.contains(HEIMU) {
                return Ok(Some(HEIMU.to_owned()));
            }
            if (last, end) == (self.paragraph, self.start) {
                return Ok(None);
            }
            let start = if paragraph == self.paragraph {
                self.start
            } else {
                0
            };
            let Some(from) = byte_offset(line, start) else {
                return Ok(None);
            };
            let to = if paragraph == last {
                let Some(to) = byte_offset(line, end) else {
                    return Ok(None);
                };
                to
            } else {
                line.len()
            };
            let Some(part) = line.get(from..to) else {
                return Ok(None);
            };
            if paragraph != self.paragraph {
                body.push_str("\n\n");
            }
            body.push_str(part);
        }
        Ok((!body.is_empty()).then_some(body))
    }
}

fn definition(
    db: &rusqlite::Connection,
    book: &str,
    generation: u64,
    version: i64,
    id: &str,
    candidate: Option<&V>,
) -> Result<Option<V>> {
    // During repair a V3 book can still be opened before the v6 migration.
    let mut query = db.prepare_cached(if version >= 4 {
        semantics::DEFINITION_SQL
    } else {
        "SELECT d.* FROM epub_definitions d
         WHERE d.book_id=? AND d.generation=? AND d.definition_id=?"
    })?;
    let mut rows = query.query(params![book, generation, id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let string = |field: &str| row.get_ref(field).ok()?.as_str().ok();
    let mut projected = semantics::definition(row, id)?;
    // Keep the window's targets and backlinks. This response only refreshes
    // content, and must not replace them with unverified cached edges.
    projected
        .as_object_mut()
        .context("annotation body")?
        .retain(|field, _| {
            matches!(
                field.as_str(),
                "id" | "body"
                    | "runs"
                    | "paragraphs"
                    | "truncated"
                    | "completeness"
                    | "missingReason"
                    | "hasHeimu"
                    | "definitionLocation"
                    | "kind"
            )
        });
    let body = projected["body"].as_str().context("definition body")?;
    let raw = string("candidates_json").unwrap_or("[]");
    let choices: Vec<V> = serde_json::from_str(raw)?;
    if projected["hasHeimu"] == true
        || body.contains(HEIMU)
        || raw.contains(HEIMU)
        || choices.iter().any(|item| {
            item["hasHeimu"] == true
                || item["target"]["hasHeimu"] == true
                || item.to_string().contains(HEIMU)
        })
        || ["image_alt", "image_caption"]
            .iter()
            .any(|s| string(s).is_some_and(|s| s.contains(HEIMU)))
    {
        return Ok(Some(response(id, HEIMU, false, true)));
    }
    // DEFINITION_SQL joins epub_definition_ranges to the live chapter key
    // and scopes reader_ranges to this book, generation and definition.
    let ranges: Vec<ReaderDefinitionRange> = string("reader_ranges")
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    if let Some(candidate) = candidate {
        // Match the id emitted by semantics::candidate, including its original
        // position before invalid candidates were filtered out.
        let item = choices
            .iter()
            .take(128)
            .enumerate()
            .find(|(i, _)| candidate == &format!("{id}:{i}"))
            .map(|(_, item)| item)
            .context("missing candidate")?;
        let dest = item.get("target").unwrap_or(item);
        ensure!(dest["type"] == "text", "not a text candidate");
        let target = Target {
            key: Some(text(dest, "chapterKey")?),
            chapter: dest["chapterIndex"].as_u64().context("candidate chapter")?,
            paragraph: dest["paragraphIndex"]
                .as_u64()
                .context("candidate paragraph")?,
            start: dest["startUtf16"].as_u64().context("candidate offset")?,
        };
        let exact = target.candidate_range(item, &ranges);
        let excerpt = item["excerpt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| item["body"].as_str())
            .unwrap_or_default();
        let mut value = expand(db, book, id, Some(target), exact, excerpt)?;
        // The reader verifies both the selected ID and its bounds before
        // replacing a candidate's local preview.
        value["candidateId"] = candidate.clone();
        return Ok(Some(value));
    }
    let preview = string("preview_kind");
    if projected.get("missingReason").is_some()
        && !(projected["missingReason"] == "definition_missing" && ranges.len() == 1)
    {
        projected["previewKind"] = json!("unavailable");
        return Ok(Some(projected));
    }
    // Prior versions persisted short page excerpts without the truncated bit.
    let excerpt = preview == Some("excerpt")
        || string("printed_page_label").is_some()
        || string("kind") == Some("index");
    if choices.len() > 1
        || preview == Some("image")
        || (ranges.is_empty()
            && !excerpt
            && projected["truncated"] != true
            && projected["completeness"] != "partial")
    {
        return Ok(Some(projected));
    }
    // The jump may precede the marker or even land in a different chapter.
    // DEFINITION_SQL verifies the owner of the actual span independently.
    let exact = match ranges.as_slice() {
        [range] => Some(range),
        _ => None,
    };
    let point = if exact.is_none() {
        let chapter = row.get::<_, u64>("target_chapter").ok();
        let paragraph = row.get::<_, u64>("target_paragraph").ok();
        chapter.zip(paragraph).map(|(chapter, paragraph)| Target {
            key: string("target_chapter_key"),
            chapter,
            paragraph,
            start: 0,
        })
    } else {
        None
    };
    let mut expanded = expand(db, book, id, point, exact, body)?;
    if expanded["hasHeimu"] != true {
        if let Some(kind) = projected.get("kind") {
            expanded["kind"] = kind.clone();
        }
        if expanded["body"] == projected["body"] {
            for field in ["runs", "paragraphs"] {
                if let Some(value) = projected.get(field) {
                    expanded[field] = value.clone();
                }
            }
        }
    }
    Ok(Some(expanded))
}

fn expand(
    db: &rusqlite::Connection,
    book: &str,
    id: &str,
    point: Option<Target<'_>>,
    exact: Option<&ReaderDefinitionRange>,
    excerpt: &str,
) -> Result<V> {
    if let Some(range) = exact {
        let target = Target {
            key: Some(&range.chapter_key),
            chapter: range.chapter_index,
            paragraph: range.start_paragraph_index,
            start: range.start_utf16,
        };
        let end = (range.end_paragraph_index, range.end_utf16);
        if let Some(body) = target.read(db, book, end)? {
            let mut value = response(id, &body, false, false);
            if value["hasHeimu"] != true {
                value["definitionLocation"] = json!({
                    "chapterKey":range.chapter_key, "chapterIndex":range.chapter_index,
                    "startParagraphIndex":range.start_paragraph_index, "startUtf16":range.start_utf16,
                    "endParagraphIndex":range.end_paragraph_index, "endUtf16":range.end_utf16
                });
            }
            return Ok(value);
        }
    } else if let Some(target) = point
        && target
            .read(db, book, (target.paragraph, target.start))?
            .is_some()
    {
        return Ok(response(id, HEIMU, false, true));
    }
    let mut value = response(id, excerpt, true, false);
    if value["completeness"] == "partial" {
        value["missingReason"] = if exact.is_some() {
            json!("invalid_anchor")
        } else {
            json!("target_missing")
        };
    }
    Ok(value)
}

fn legacy(db: &rusqlite::Connection, book: &str, id: &str) -> Result<V> {
    let mut parts = id
        .strip_prefix("epub-")
        .context("missing definition")?
        .split('-');
    let mut next = || -> Result<u64> { Ok(parts.next().context("legacy note id")?.parse()?) };
    let (chapter, paragraph, ordinal) = (next()?, next()?, next()?);
    ensure!(
        id == format!("epub-{chapter}-{paragraph}-{ordinal}"),
        "legacy note id"
    );
    let mut query = db.prepare_cached(
        "SELECT n.body_text,n.target_chapter,n.target_paragraph
         FROM epub_notes n JOIN spine_items s ON s.id=n.spine_id AND s.book_id=n.book_id
           AND s.ordinal=n.chapter_index
         WHERE n.book_id=? AND n.chapter_index=? AND n.paragraph_index=? AND n.ordinal=?",
    )?;
    let mut rows = query.query(params![book, chapter, paragraph, ordinal])?;
    let row = rows.next()?.context("missing definition")?;
    let body = row.get_ref(0)?.as_str()?;
    // The old table has a 16384-character CHECK and no truncation flag.
    let clipped = body.chars().count() == 16_384;
    if clipped {
        let point = row
            .get::<_, Option<u64>>(1)?
            .zip(row.get(2)?)
            .map(|(chapter, paragraph)| Target {
                key: None,
                chapter,
                paragraph,
                start: 0,
            });
        return expand(db, book, id, point, None, body);
    }
    Ok(response(id, body, false, false))
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    fn fixture(root: &Path) -> Result<Client> {
        let c = test_client(root)?;
        c.personal.db.execute_batch(
            r#"INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,semantic_version,semantic_generation)
               VALUES('b','local','b','book','TXT',0,4,7);
               INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,paragraphs_json)
               VALUES ('s','b',0,'chapter','source',1,'["A1B1"]'),
                      ('t','b',9,'chapter','notes',2,'["target"]');
               INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text,
                   target_chapter_key,target_chapter,target_paragraph,target_offset_utf16)
               VALUES('b',7,'d','notes','footnote','modern','notes',9,0,0);
               INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                  ordinal,channel,kind,definition_id,source_kind,start_utf16,end_utf16,label,
                  target_document_key,target_chapter_key,target_chapter,target_paragraph)
               VALUES('b',7,'ref','s',0,0,0,'annotation','footnote','d','text',1,2,'1','notes','notes',9,0);
               INSERT INTO reading_progress(book_id,current_locator,furthest_locator,updated_at)
               VALUES('b','{"paragraphIndex":0}','{"paragraphIndex":2}',123);"#
        )?;
        Ok(c)
    }

    fn request(id: &str) -> V {
        json!({"mode":"annotationBody","definitionId":id,"semanticGeneration":7})
    }

    // test_client opens a migrated partition. Exercise the real v6 key and CHECKs.
    fn insert_range(
        db: &rusqlite::Connection,
        ordinal: i64,
        (first, start): (i64, i64),
        (last, end): (i64, i64),
    ) -> Result<()> {
        db.execute(
            "INSERT INTO epub_definition_ranges(book_id,generation,definition_id,ordinal,
                chapter_key,chapter_index,start_paragraph,start_utf16,end_paragraph,end_utf16,evidence)
             VALUES ('b',7,'d',?,'notes',9,?,?,?,?,'explicit_container')",
            params![ordinal, first, start, last, end],
        )?;
        Ok(())
    }

    #[test]
    fn owner_window_keeps_uncited_notes_and_cross_chapter_backlinks_by_id() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET paragraphs_json='["𠮷注","同文","同文"]' WHERE id='t';
               UPDATE epub_definitions SET kind='endnote',target_offset_utf16=2,body_text='注';
               INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,
                   body_text,target_chapter_key,target_chapter,target_paragraph,target_offset_utf16)
               VALUES ('b',7,'a','notes','endnote','同文','notes',9,1,0),
                      ('b',7,'z','notes','endnote','同文','notes',9,2,0),
                      ('b',7,'wrong','notes','endnote','stale','old-key',9,1,0),
                      ('b',6,'old','notes','endnote','old','notes',9,1,0),
                      ('b',7,'idx','notes','index','unrelated','notes',9,1,0);
               INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                  ordinal,channel,kind,definition_id,source_kind,start_utf16,end_utf16,label,target_document_key)
               VALUES('b',7,'again','s',0,0,1,'annotation','endnote','d','text',3,4,'1','notes'),
                     ('b',7,'stale','s',0,0,2,'annotation','endnote','d','text',0,1,'1','notes');"#,
        )?;
        let notes = c.load_window("b", &json!({"mode":"chapter","chapterIndex":9}))?;
        let owner = &notes["chapters"][0];
        assert_eq!(owner["paragraphs"][0]["inlineRefs"], json!([]));
        let bodies = &owner["annotationBodies"];
        assert_eq!(bodies.as_object().unwrap().len(), 3);
        assert_eq!(bodies["a"]["kind"], "endnote");
        assert_eq!(bodies["a"]["backlinks"], json!([]));
        assert_eq!(bodies["a"]["definitionLocation"]["startParagraphIndex"], 1);
        assert_eq!(bodies["z"]["definitionLocation"]["startParagraphIndex"], 2);
        let cited = &bodies["d"];
        assert_eq!(cited["semanticGeneration"], 7);
        let links = cited["backlinks"].as_array().context("backlinks")?;
        assert_eq!(links.len(), 2);
        assert_eq!(
            links[0],
            json!({"refId":"ref","chapterKey":"source","chapterIndex":0,
            "paragraphIndex":0,"semanticGeneration":7,
            "anchor":{"type":"text","label":"1","startUtf16":1,"endUtf16":2}})
        );
        assert_eq!(links[1]["refId"], "again");
        assert_eq!(links[1]["anchor"]["startUtf16"], 3);
        let source = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        let visible = &source["chapters"][0]["annotationBodies"];
        assert_eq!(visible.as_object().unwrap().len(), 1);
        assert_eq!(&visible["d"], cited);
        assert_eq!(c.load_window("b", &request("a"))?["body"], "同文");
        Ok(())
    }

    #[test]
    fn bounded_definition_reads_only_the_published_utf16_range() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            "UPDATE epub_definitions SET kind='endnote',target_offset_utf16=2,body_text='开',truncated=1;",
        )?;
        insert_range(&c.personal.db, 0, (0, 2), (1, 3))?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &["𠮷开头".into(), "末𠮷不能带出".into(), "下一条".into()],
            None,
        )?;
        let result = c.load_window("b", &request("d"))?;
        let chapter = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        assert_eq!(
            chapter["chapters"][0]["annotationBodies"]["d"]["definitionLocation"],
            result["definitionLocation"]
        );
        assert_eq!(
            result["definitionLocation"],
            json!({"chapterKey":"notes","chapterIndex":9,
            "startParagraphIndex":0,"startUtf16":2,"endParagraphIndex":1,"endUtf16":3})
        );
        assert_eq!(result["body"], "开头\n\n末𠮷");
        assert_eq!(result["semanticGeneration"], 7);
        assert_eq!(result["completeness"], "complete");
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET end_utf16=0")?;
        assert_eq!(c.load_window("b", &request("d"))?["body"], "开头\n\n");
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET end_utf16=99")?;
        let beyond = c.load_window("b", &request("d"))?;
        assert_eq!(beyond["body"], "开");
        assert_eq!(beyond["completeness"], "partial");
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET end_utf16=2")?;
        let split = c.load_window("b", &request("d"))?;
        assert_eq!(split["body"], "开");
        assert_eq!(split["truncated"], true);
        assert_eq!(split["completeness"], "partial");
        assert_eq!(split["missingReason"], "invalid_anchor");
        assert!(split.get("definitionLocation").is_none());
        assert!(insert_range(&c.personal.db, 1, (0, 2), (0, 1)).is_err());
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET start_utf16=1,end_utf16=3")?;
        let split_start = c.load_window("b", &request("d"))?;
        assert_eq!(split_start["body"], "开");
        assert_eq!(split_start["completeness"], "partial");
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET start_utf16=2,end_utf16=2")?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &["𠮷开头".into(), "末尾[黑幕]".into()],
            None,
        )?;
        assert_eq!(c.load_window("b", &request("d"))?["body"], HEIMU);
        Ok(())
    }

    #[test]
    fn exact_body_uses_only_its_own_range_even_when_the_jump_differs() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET paragraphs_json='["①甲注②乙注正文"]' WHERE id='t';
               UPDATE epub_definitions SET body_text='甲注②乙注正文',
                   target_chapter_key='source',target_chapter=0;
               INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
                 VALUES('x','local','x','other','TXT',0);
               INSERT INTO epub_definition_ranges VALUES
                 ('b',6,'d',0,'notes',9,0,1,0,8,'explicit_container',0),
                 ('b',7,'other',0,'notes',9,0,4,0,6,'explicit_container',0),
                 ('x',7,'d',0,'notes',9,0,1,0,8,'explicit_container',0);"#,
        )?;
        insert_range(&c.personal.db, 0, (0, 1), (0, 3))?;
        let result = c.load_window("b", &request("d"))?;
        assert_eq!(result["body"], "甲注");
        assert_eq!(result["completeness"], "complete");
        assert_eq!(result["definitionLocation"]["chapterKey"], "notes");
        assert_eq!(result["definitionLocation"]["endUtf16"], 3);
        Ok(())
    }

    #[test]
    fn old_or_unscoped_ranges_cannot_complete_a_truncated_note() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET paragraphs_json='["摘录剩余②另一注正文"]' WHERE id='t';
               UPDATE epub_definitions SET body_text='摘录',truncated=1;
               UPDATE local_books SET semantic_version=3;"#,
        )?;
        insert_range(&c.personal.db, 0, (0, 0), (0, 4))?;
        let v3 = c.load_window("b", &request("d"))?;
        assert_eq!(v3["body"], "摘录");
        assert_eq!(v3["completeness"], "partial");
        assert_eq!(v3["missingReason"], "target_missing");
        assert!(v3.get("definitionLocation").is_none());
        c.personal.db.execute_batch(
            "UPDATE local_books SET semantic_version=4;
             UPDATE epub_definition_ranges SET generation=6;",
        )?;
        let stale = c.load_window("b", &request("d"))?;
        assert_eq!(stale["body"], "摘录");
        assert_eq!(stale["completeness"], "partial");
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET paragraphs_json='["摘录剩余[黑幕]"]' WHERE id='t';"#,
        )?;
        let hidden = c.load_window("b", &request("d"))?;
        assert_eq!(hidden["body"], HEIMU);
        assert_eq!(hidden["hasHeimu"], true);
        Ok(())
    }

    #[test]
    fn stored_backlinks_and_paragraphs_respect_identity_and_concealment() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            r#"ALTER TABLE epub_definitions ADD COLUMN backlinks_json TEXT;
               ALTER TABLE epub_definitions ADD COLUMN paragraphs_json TEXT;
               UPDATE epub_definitions SET body_text='',kind='endnote',
                   paragraphs_json='[{"text":"首段","runs":[{"type":"em","text":"首段"}]},{"text":"续段"}]';"#
        )?;
        let saved = json!({"refId":"second","chapterIndex":0,"chapterKey":"source","paragraphIndex":0,
            "anchor":{"type":"text","label":"1","startUtf16":3,"endUtf16":4}});
        let mut links = vec![saved.clone(), saved.clone()];
        for (key, value) in [
            ("semanticGeneration", json!(6)),
            ("chapterKey", json!("bad-key")),
            ("paragraphIndex", json!(1)),
            ("refId", json!("ref")),
        ] {
            let mut invalid = saved.clone();
            invalid["refId"] = json!(key);
            invalid[key] = value;
            links.push(invalid);
        }
        c.personal.db.execute(
            "UPDATE epub_definitions SET backlinks_json=?",
            [serde_json::to_string(&links)?],
        )?;
        let chapter = json!({"mode":"chapter","chapterIndex":9});
        let view = c.load_window("b", &chapter)?;
        let note = &view["chapters"][0]["annotationBodies"]["d"];
        assert_eq!(note["backlinks"].as_array().unwrap().len(), 2);
        assert_eq!(note["backlinks"][0]["refId"], "ref");
        assert_eq!(note["backlinks"][1]["refId"], "second");
        assert_eq!(note["paragraphs"][0]["runs"][0]["type"], "em");
        assert_eq!(c.load_window("b", &request("d"))?["body"], "首段\n\n续段");
        c.personal.db.execute_batch(
            r#"UPDATE spine_items SET paragraphs_json='["A1B1[黑幕]"]' WHERE id='s';
               UPDATE epub_definitions SET paragraphs_json='[{"text":"secret","hasHeimu":true}]';"#,
        )?;
        let hidden = c.load_window("b", &chapter)?;
        let note = &hidden["chapters"][0]["annotationBodies"]["d"];
        assert_eq!(note["backlinks"], json!([]));
        assert_eq!(note["body"], HEIMU);
        assert!(!note.to_string().contains("secret"));
        assert_eq!(c.load_window("b", &request("d"))?["body"], HEIMU);
        Ok(())
    }

    #[test]
    fn cross_chapter_body_keeps_window_and_position_and_preserves_unicode_tail() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        let long = format!("{} END𠮷", "文".repeat(22_000));
        let db = &c.personal.db;
        ps_db::content::write_chapter_content(
            db,
            "t",
            &[format!("𠮷{long}"), "other note".into()],
            None,
        )?;
        db.execute(
            "UPDATE epub_definitions SET body_text=?,truncated=1,target_offset_utf16=2",
            ["文".repeat(16_384)],
        )?;
        insert_range(
            db,
            0,
            (0, 2),
            (0, 2 + i64::try_from(long.encode_utf16().count())?),
        )?;
        let current = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        assert_eq!(current["chapters"][0]["semanticGeneration"], 7);
        let loader: Loader = Box::new(|| anyhow::bail!("should never load image"));
        let token = c
            .host
            .open_pages("b", HashMap::from([("image".into(), loader)]))?;
        c.sessions
            .insert(format!("window:1:b:{token}"), token.clone());
        let before = c.sessions.resources.clone();
        let changes = |client: &Client| {
            client
                .personal
                .db
                .query_row("SELECT total_changes()", [], |r| r.get::<_, i64>(0))
        };
        let writes = changes(&c)?;
        let result = c.load_window("b", &request("d"))?;
        assert_eq!(result["body"].as_str(), Some(long.as_str()));
        assert_eq!(result["truncated"], false);
        for name in ["toc", "chapters", "windowId", "windowGeneration"] {
            assert!(result.get(name).is_none());
        }
        assert_eq!(changes(&c)?, writes);
        let progress: (String,String,i64) = c.personal.db.query_row(
            "SELECT current_locator,furthest_locator,updated_at FROM reading_progress WHERE book_id='b'",
            [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?;
        assert_eq!(
            progress,
            (
                r#"{"paragraphIndex":0}"#.into(),
                r#"{"paragraphIndex":2}"#.into(),
                123
            )
        );
        assert_eq!(c.sessions.resources, before);
        assert!(c.host.has_session(&token));
        c.release_window("b", &token);
        assert!(!c.host.has_session(&token));
        Ok(())
    }

    #[test]
    fn full_stored_definition_needs_no_resident_or_matching_spine() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        let long = format!("{}\n\n末段🪷", "abc".repeat(10_000));
        c.personal.db.execute(
            "UPDATE epub_definitions SET body_text=?,target_chapter=NULL,target_paragraph=NULL",
            [&long],
        )?;
        let result = c.load_window("b", &request("d"))?;
        assert_eq!(result["body"].as_str(), Some(long.as_str()));
        assert_eq!(result["truncated"], false);
        assert!(c.sessions.is_empty());
        Ok(())
    }

    #[test]
    fn pure_legacy_and_partial_generations_keep_only_valid_distinct_markers() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        c.personal.db.execute_batch(
            "INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16)
             VALUES ('s','b',0,0,0,'1','same anchor',1,2),('s','b',0,0,1,'1','other',3,4),('s','b',0,0,2,'X','stale',0,1);"
        )?;
        let chapter = json!({"mode":"chapter","chapterIndex":0});
        let mixed = c.load_window("b", &chapter)?;
        let ch = &mixed["chapters"][0];
        let para = &ch["paragraphs"][0];
        assert_eq!(para["footnotes"].as_array().unwrap().len(), 1);
        assert_eq!(para["inlineRefs"].as_array().unwrap().len(), 2);
        let second = &para["inlineRefs"][1];
        assert_eq!(second["anchor"]["startUtf16"], 3);
        assert_eq!(ch["annotationBodies"]["epub-0-0-1"]["body"], "other");
        assert_eq!(c.load_window("b", &request("epub-0-0-1"))?["body"], "other");
        c.personal
            .db
            .execute_batch("UPDATE local_books SET semantic_version=0,semantic_generation=0")?;
        let old = c.load_window("b", &chapter)?;
        let notes = &old["chapters"][0]["paragraphs"][0]["footnotes"];
        assert_eq!(notes.as_array().unwrap().len(), 2);
        assert_eq!(notes[0]["body"], "same anchor");
        let mut read = request("epub-0-0-1");
        read["semanticGeneration"] = json!(0);
        assert_eq!(c.load_window("b", &read)?["body"], "other");
        Ok(())
    }

    #[test]
    fn excerpts_require_verified_target_and_mask_the_whole_paragraph() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        let long = format!("{}tail", "a".repeat(1000));
        insert_range(&c.personal.db, 0, (0, 0), (0, i64::try_from(long.len())?))?;
        for n in [240, 320] {
            ps_db::content::write_chapter_content(
                &c.personal.db,
                "t",
                std::slice::from_ref(&long),
                None,
            )?;
            c.personal.db.execute(
                "UPDATE epub_definitions SET body_text=?,kind='index'",
                ["a".repeat(n)],
            )?;
            assert_eq!(c.load_window("b", &request("d"))?["body"], long);
        }
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET chapter_key='wrong'")?;
        let mismatch = c.load_window("b", &request("d"))?;
        assert_eq!(mismatch["truncated"], true);
        assert_eq!(mismatch["body"], "a".repeat(320));
        c.personal
            .db
            .execute_batch("UPDATE epub_definition_ranges SET chapter_key='notes'")?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &[format!("{long}[黑幕]secret")],
            None,
        )?;
        let hidden = c.load_window("b", &request("d"))?;
        assert_eq!(hidden["body"], HEIMU);
        assert_eq!(hidden["hasHeimu"], true);
        Ok(())
    }

    #[test]
    fn inline_candidate_id_round_trips_with_the_definition_and_published_bounds() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        let choices = json!([
            {"type":"text","chapterKey":"notes","chapterIndex":9,"paragraphIndex":0,
             "startUtf16":0,"excerpt":"a","resolution":"ambiguous",
             "definitionRanges":[{"chapterKey":"notes","chapterIndex":9,
                "startParagraphIndex":0,"startUtf16":1,"endParagraphIndex":0,"endUtf16":4,
                "evidence":"explicit_container","hideEligible":true}]},
            {"type":"text","chapterKey":"notes","chapterIndex":9,"paragraphIndex":0,
             "startUtf16":4,"excerpt":"e","resolution":"ambiguous"}
        ]);
        for table in ["epub_links", "epub_definitions"] {
            c.personal.db.execute(
                &format!("UPDATE {table} SET candidates_json=?"),
                [choices.to_string()],
            )?;
        }
        insert_range(&c.personal.db, 0, (0, 1), (0, 4))?;
        insert_range(&c.personal.db, 1, (0, 4), (0, 6))?;
        let window = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        let chapter = &window["chapters"][0];
        let link = &chapter["paragraphs"][0]["inlineRefs"][0];
        let choice = &link["candidates"][0];
        assert_eq!(
            choice["id"],
            chapter["annotationBodies"]["d"]["candidates"][0]["id"]
        );
        assert_eq!(choice["definitionRanges"][0]["hideEligible"], false);
        let mut read = request("d");
        read["candidateId"] = choice["id"].clone();
        let full = c.load_window("b", &read)?;
        assert_eq!(full["candidateId"], "d:0");
        assert_eq!(full["body"], "arg");
        assert_eq!(full["definitionLocation"]["startUtf16"], 1);
        Ok(())
    }

    #[test]
    fn same_paragraph_choices_must_have_a_unique_published_span() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        let choices = json!([
            {"type":"text","chapterIndex":9,"chapterKey":"notes","paragraphIndex":0,"startUtf16":1,"excerpt":"甲"},
            {"target":{"type":"text","chapterIndex":9,"chapterKey":"notes","paragraphIndex":0,"startUtf16":5},
             "excerpt":"乙","ranges":[{"chapterKey":"notes","chapterIndex":9,
                "startParagraphIndex":0,"startUtf16":5,"endParagraphIndex":0,"endUtf16":7}]}
        ]);
        c.personal.db.execute(
            "UPDATE epub_definitions SET candidates_json=?",
            [choices.to_string()],
        )?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &["①甲𠮷②乙注正文".into()],
            None,
        )?;
        insert_range(&c.personal.db, 0, (0, 5), (0, 7))?;
        insert_range(&c.personal.db, 1, (0, 1), (0, 4))?;
        let mut read = request("d");
        read["candidateId"] = json!("d:0");
        let first = c.load_window("b", &read)?;
        assert_eq!(first["candidateId"], "d:0");
        assert_eq!(first["body"], "甲𠮷");
        assert_eq!(first["completeness"], "complete");
        assert_eq!(first["definitionLocation"]["endUtf16"], 4);
        insert_range(&c.personal.db, 2, (0, 1), (0, 7))?;
        let ambiguous = c.load_window("b", &read)?;
        assert_eq!(ambiguous["body"], "甲");
        assert_eq!(ambiguous["completeness"], "partial");
        read["candidateId"] = json!("d:1");
        let second = c.load_window("b", &read)?;
        assert_eq!(second["candidateId"], "d:1");
        assert_eq!(second["body"], "乙注");
        assert_eq!(second["definitionLocation"]["startUtf16"], 5);
        assert_eq!(second["definitionLocation"]["endUtf16"], 7);
        c.personal
            .db
            .execute_batch("DELETE FROM epub_definition_ranges WHERE ordinal=0")?;
        let absent = c.load_window("b", &read)?;
        assert_eq!(absent["body"], "乙");
        assert_eq!(absent["truncated"], true);
        assert_eq!(absent["completeness"], "partial");
        assert!(absent.get("definitionLocation").is_none());
        c.personal
            .db
            .execute_batch("UPDATE local_books SET semantic_version=3")?;
        read["candidateId"] = json!("d:0");
        assert_eq!(c.load_window("b", &read)?["body"], "甲");
        Ok(())
    }

    #[test]
    fn candidate_requires_a_specific_choice_and_a_valid_utf16_boundary() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &["𠮷alpha tail".into(), "beta tail".into()],
            None,
        )?;
        let choices = json!([
            {"type":"text","chapterIndex":9,"chapterKey":"notes","paragraphIndex":0,"startUtf16":1,"excerpt":"alpha"},
            {"target":{"type":"text","chapterIndex":9,"chapterKey":"notes","paragraphIndex":1,"startUtf16":0},"excerpt":"beta"}
        ]);
        insert_range(&c.personal.db, 0, (1, 0), (1, 9))?;
        insert_range(&c.personal.db, 1, (0, 1), (0, 12))?;
        c.personal.db.execute(
            "UPDATE epub_definitions SET candidates_json=?",
            [choices.to_string()],
        )?;
        let mut read = request("d");
        assert_eq!(c.load_window("b", &read)?["body"], "modern");
        read["candidateId"] = json!("d:0");
        assert_eq!(c.load_window("b", &read)?["truncated"], true);
        read["candidateId"] = json!("d:1");
        assert_eq!(c.load_window("b", &read)?["body"], "beta tail");
        read["candidateId"] = json!("d:2");
        assert!(c.load_window("b", &read).is_err());
        Ok(())
    }

    #[test]
    fn legacy_markdown_never_extends_a_clipped_definition_by_prefix() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        let long = format!("{} tail", "x".repeat(22_000));
        c.personal.db.execute("INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16,target_chapter,target_paragraph)
            VALUES ('s','b',0,0,0,'[^1]',?,0,4,9,0)",[&long[..16_384]])?;
        c.personal.db.execute_batch(
            r#"UPDATE local_books SET semantic_version=0,semantic_generation=0;
            UPDATE spine_items SET paragraphs_json='["[^1]"]' WHERE id='s'"#,
        )?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &[format!("[^1]: {long}")],
            None,
        )?;
        let ch = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        let note = &ch["chapters"][0]["paragraphs"][0]["footnotes"][0];
        assert_eq!(note["truncated"], true);
        let mut read = request(note["id"].as_str().unwrap());
        read["semanticGeneration"] = ch["chapters"][0]["semanticGeneration"].clone();
        let result = c.load_window("b", &read)?;
        assert_eq!(result["body"], &long[..16_384]);
        assert_eq!(result["completeness"], "partial");
        assert_eq!(result["missingReason"], "target_missing");
        Ok(())
    }

    #[test]
    fn stale_or_inaccessible_definitions_fail_closed() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = fixture(root.path())?;
        assert!(c.load_window("b", &request("missing")).is_err());
        let mut old = request("d");
        old["semanticGeneration"] = json!(6);
        assert!(c.load_window("b", &old).is_err());
        c.personal
            .db
            .execute_batch("UPDATE local_books SET status='taken_down'")?;
        assert!(c.load_window("b", &request("d")).is_err());
        Ok(())
    }
}
