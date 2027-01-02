//! Definition reads share the published snapshot, never a chapter window.
use super::*;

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
            definition(&tx, book, generation, id, request.get("candidateId"))?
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
        "completeness":if truncated { "truncated" } else { "complete" }});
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
    start: usize,
    end: Option<(u64, usize)>,
}

fn byte_offset(line: &str, utf16: usize) -> Option<usize> {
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
    // Only read the stored destination. Never scan adjacent paragraphs or
    // reinterpret a printed page label as an ordinal.
    fn read(&self, db: &rusqlite::Connection, book: &str) -> Result<Option<String>> {
        let last = self.end.map_or(self.paragraph, |(p, _)| p);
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
            let line = row.get_ref(1)?.as_str()?;
            if line.contains(HEIMU) {
                return Ok(Some(HEIMU.to_owned()));
            }
            let start = if paragraph == self.paragraph {
                self.start
            } else {
                0
            };
            let Some(from) = byte_offset(line, start) else {
                return Ok(None);
            };
            let to = if let Some((end, offset)) = self.end
                && paragraph == end
            {
                let Some(to) = byte_offset(line, offset) else {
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
        Ok(Some(body))
    }
}

fn definition(
    db: &rusqlite::Connection,
    book: &str,
    generation: u64,
    id: &str,
    candidate: Option<&V>,
) -> Result<Option<V>> {
    let mut query = db.prepare_cached(semantics::DEFINITION_SQL)?;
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
            start: usize::try_from(dest["startUtf16"].as_u64().context("candidate offset")?)?,
            end: None,
        };
        let excerpt = item["excerpt"].as_str().unwrap_or_default();
        return Ok(Some(expand(db, book, id, target, excerpt, false)?));
    }
    let truncated = projected["truncated"] == true;
    let preview = string("preview_kind");
    if projected.get("missingReason").is_some() {
        projected["previewKind"] = json!("unavailable");
        return Ok(Some(projected));
    }
    // Prior versions persisted short page excerpts without the truncated bit.
    let excerpt = preview == Some("excerpt")
        || string("printed_page_label").is_some()
        || string("kind") == Some("index");
    if (truncated || excerpt)
        && choices.len() <= 1
        && !body.is_empty()
        && preview != Some("image")
        && let Some(key) = string("target_chapter_key").filter(|key| !key.is_empty())
        && let Some(chapter) = row.get("target_chapter")?
        && let Some(paragraph) = row.get("target_paragraph")?
    {
        let location = &projected["definitionLocation"];
        if location.is_null()
            && (semantics::present(row, "target_end_paragraph")
                || semantics::present(row, "target_end_utf16"))
        {
            // A broken bound is not permission to read the rest of the paragraph.
            return Ok(Some(projected));
        }
        let start = match location["startUtf16"].as_u64() {
            Some(value) => usize::try_from(value)?,
            None => row
                .get::<_, Option<usize>>("target_offset_utf16")?
                .unwrap_or_default(),
        };
        let end = location["endParagraphIndex"]
            .as_u64()
            .zip(
                location["endUtf16"]
                    .as_u64()
                    .and_then(|u| usize::try_from(u).ok()),
            )
            .filter(|end| *end > (paragraph, start));
        let target = Target {
            key: Some(key),
            chapter,
            paragraph,
            start,
            end,
        };
        let mut expanded = expand(db, book, id, target, body, truncated)?;
        if !location.is_null() {
            expanded["definitionLocation"] = location.clone();
        }
        return Ok(Some(expanded));
    }
    Ok(Some(projected))
}

fn expand(
    db: &rusqlite::Connection,
    book: &str,
    id: &str,
    target: Target<'_>,
    excerpt: &str,
    known_truncated: bool,
) -> Result<V> {
    if let Some(line) = target.read(db, book)? {
        let line = line.trim_start();
        if line == HEIMU
            || (!excerpt.trim().is_empty()
                && line.starts_with(excerpt.trim())
                && (!known_truncated || line.len() > excerpt.trim().len()))
        {
            return Ok(response(id, line, false, false));
        }
    }
    // Preserve the original when its source is missing, stale or ambiguous.
    Ok(response(id, excerpt, true, false))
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
        "SELECT n.body_text,n.label,n.target_chapter,n.target_paragraph
         FROM epub_notes n JOIN spine_items s ON s.id=n.spine_id AND s.book_id=n.book_id
           AND s.ordinal=n.chapter_index
         WHERE n.book_id=? AND n.chapter_index=? AND n.paragraph_index=? AND n.ordinal=?",
    )?;
    let mut rows = query.query(params![book, chapter, paragraph, ordinal])?;
    let row = rows.next()?.context("missing definition")?;
    let body = row.get_ref(0)?.as_str()?;
    // The old table has a 16384-character CHECK and no truncation flag.
    let clipped = body.chars().count() == 16_384;
    if clipped && let (Some(chapter), Some(paragraph)) = (row.get(2)?, row.get(3)?) {
        let target = Target {
            key: None,
            chapter,
            paragraph,
            start: 0,
            end: None,
        };
        if let Some(line) = target.read(db, book)? {
            let label = row.get_ref(1)?.as_str()?;
            let text = line
                .strip_prefix(&format!("{label}:"))
                .unwrap_or(&line)
                .trim_start();
            if text == HEIMU || (text.starts_with(body) && text.len() > body.len()) {
                return Ok(response(id, text, false, false));
            }
        }
    }
    Ok(response(id, body, clipped, false))
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    fn fixture(root: &Path) -> Result<Client> {
        let c = test_client(root)?;
        c.personal.db.execute_batch(
            r#"INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,semantic_version,semantic_generation)
               VALUES('b','local','b','book','TXT',0,2,7);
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
            "ALTER TABLE epub_definitions ADD COLUMN target_end_paragraph INTEGER;
             ALTER TABLE epub_definitions ADD COLUMN target_end_utf16 INTEGER;
             UPDATE epub_definitions SET kind='endnote',target_offset_utf16=2,
                    target_end_paragraph=1,target_end_utf16=3,body_text='开',truncated=1;",
        )?;
        ps_db::content::write_chapter_content(
            &c.personal.db,
            "t",
            &["𠮷开头".into(), "末𠮷不能带出".into(), "下一条".into()],
            None,
        )?;
        let chapter = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        let location = &chapter["chapters"][0]["annotationBodies"]["d"]["definitionLocation"];
        assert_eq!(
            location,
            &json!({"chapterKey":"notes","chapterIndex":9,
            "startParagraphIndex":0,"startUtf16":2,"endParagraphIndex":1,"endUtf16":3})
        );
        let result = c.load_window("b", &request("d"))?;
        assert_eq!(result["body"], "开头\n\n末𠮷");
        assert_eq!(result["semanticGeneration"], 7);
        assert_eq!(&result["definitionLocation"], location);
        assert_eq!(result["completeness"], "complete");
        c.personal
            .db
            .execute_batch("UPDATE epub_definitions SET target_end_utf16=2")?;
        let split = c.load_window("b", &request("d"))?;
        assert_eq!(split["body"], "开");
        assert_eq!(split["truncated"], true);
        c.personal.db.execute_batch(
            "UPDATE epub_definitions SET target_end_paragraph=0,target_end_utf16=1",
        )?;
        let reversed = c.load_window("b", &request("d"))?;
        assert_eq!(reversed["body"], "开");
        assert_eq!(reversed["truncated"], true);
        assert!(reversed.get("definitionLocation").is_none());
        c.personal.db.execute_batch(
            "UPDATE epub_definitions SET target_end_paragraph=1,target_end_utf16=2",
        )?;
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
            .execute_batch("UPDATE epub_definitions SET target_chapter_key='wrong'")?;
        let mismatch = c.load_window("b", &request("d"))?;
        assert_eq!(mismatch["truncated"], true);
        assert_eq!(mismatch["body"], "a".repeat(320));
        c.personal
            .db
            .execute_batch("UPDATE epub_definitions SET target_chapter_key='notes'")?;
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
    fn legacy_markdown_recovers_only_its_matched_long_definition() -> Result<()> {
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
        assert_eq!(result["body"], long);
        assert_eq!(result["completeness"], "complete");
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
