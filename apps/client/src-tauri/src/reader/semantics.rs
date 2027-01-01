use super::*;
use rusqlite::{Connection, Row};

// The v4 tables are still readable during repair. Look up extension columns
// by name so adding or omitting a preview field does not change row offsets.
fn string(row: &Row<'_>, name: &str) -> Option<String> {
    row.get(name).ok()
}

fn present(row: &Row<'_>, name: &str) -> bool {
    row.get_ref(name)
        .is_ok_and(|v| !matches!(v, rusqlite::types::ValueRef::Null))
}

fn target(row: &Row<'_>) -> Option<V> {
    let explicit = string(row, "target_type").or_else(|| string(row, "target_kind"));
    // In legacy links image_occurrence identifies the *source* icon. It
    // must never turn an icon pointing to a note into an image destination.
    let kind = if present(row, "target_occurrence") {
        "image"
    } else if let Some(kind) = explicit.as_deref() {
        kind
    } else if present(row, "image_occurrence")
        && (string(row, "source_kind").as_deref() != Some("image")
            || string(row, "kind").as_deref() == Some("image"))
    {
        "image"
    } else if present(row, "target_paragraph") {
        "text"
    } else if present(row, "target_chapter") || present(row, "target_chapter_key") {
        "chapter"
    } else {
        "auxiliary"
    };
    if kind == "auxiliary" {
        let doc = string(row, "target_document_key").or_else(|| string(row, "document_key"))?;
        let fragment = string(row, "target_fragment").or_else(|| string(row, "fragment"));
        return Some(json!({"type":"auxiliary","documentKey":doc,"fragment":fragment}));
    }
    let key = string(row, "target_chapter_key").filter(|s| !s.is_empty())?;
    let index = row.get::<_, usize>("target_chapter").ok()?;
    let mut value = json!({"type":kind,"chapterKey":key,"chapterIndex":index});
    match kind {
        "chapter" => {}
        "text" => {
            value["paragraphIndex"] = json!(row.get::<_, usize>("target_paragraph").ok()?);
            let start = if present(row, "target_offset_utf16") {
                row.get::<_, usize>("target_offset_utf16").ok()?
            } else {
                0
            };
            value["startUtf16"] = json!(start);
            if let Some(exact) = string(row, "target_exact").or_else(|| string(row, "exact")) {
                value["exact"] = json!(exact);
            }
        }
        "image" => {
            let name = if present(row, "target_occurrence") {
                "target_occurrence"
            } else {
                "image_occurrence"
            };
            value["occurrence"] = json!(row.get::<_, usize>(name).ok()?);
            for (field, column) in [("alt", "target_alt"), ("caption", "target_caption")] {
                if let Some(s) = string(row, column)
                    .or_else(|| string(row, &format!("image_{field}")))
                    .or_else(|| string(row, field))
                {
                    value[field] = json!(s);
                }
            }
        }
        _ => return None,
    }
    Some(value)
}

fn redact(dto: &mut V) {
    dto["hasHeimu"] = json!(true);
    if dto.get("body").is_some() {
        dto["body"] = json!("[黑幕]");
    }
    if let Some(target) = dto.get_mut("target").and_then(V::as_object_mut) {
        for name in ["alt", "caption", "exact"] {
            target.remove(name);
        }
    }
    if let Some(image) = dto.get_mut("image").and_then(V::as_object_mut) {
        image.remove("alt");
        image.remove("caption");
    }
    if let Some(items) = dto.get_mut("candidates").and_then(V::as_array_mut) {
        for item in items {
            if let Some(fields) = item.as_object_mut() {
                fields.remove("excerpt");
                fields.insert("label".into(), json!("隐藏内容"));
                fields.remove("printedPageLabel");
                redact(item);
            }
        }
    }
}

fn preview(row: &Row<'_>, dto: &mut V) {
    let kind = string(row, "preview_kind");
    let printed = string(row, "printed_page_label");
    if let Some(label) = &printed {
        dto["printedPageLabel"] = json!(label);
    }
    if let Some(original) = string(row, "original_kind")
        && matches!(
            original.as_str(),
            "toc"
                | "nav"
                | "chapter_nav"
                | "internal_link"
                | "backlink"
                | "page_reference"
                | "index_reference"
        )
    {
        dto["originalKind"] = json!(original);
    }
    if dto["target"]["type"] == "image" {
        let occurrence = dto["target"]["occurrence"].clone();
        if dto.get("body").is_some() {
            let mut image = json!({"occurrence":occurrence});
            for name in ["alt", "caption"] {
                if let Some(value) = dto["target"].get(name) {
                    image[name] = value.clone();
                }
            }
            dto["image"] = image;
        } else {
            dto["targetOccurrence"] = occurrence;
        }
    }
    if let Some((start, end)) = source_range(row) {
        dto["sourceRange"] = json!({"startUtf16":start,"endUtf16":end});
    }
    let mut hidden = row.get::<_, bool>("has_heimu").unwrap_or(false)
        || dto["body"].as_str().is_some_and(|s| s.contains("[黑幕]"))
        || ["exact", "alt", "caption"].iter().any(|k| {
            dto["target"][*k]
                .as_str()
                .is_some_and(|s| s.contains("[黑幕]"))
        });
    if let Some(raw) = string(row, "candidates_json")
        && let Ok(V::Array(items)) = serde_json::from_str(&raw)
    {
        hidden |= raw.contains("[黑幕]") || items.iter().any(|v| v["hasHeimu"] == true);
        let id = dto["id"].as_str().unwrap_or_default();
        let candidates: Vec<_> = items
            .into_iter()
            .take(128)
            .enumerate()
            .filter_map(|(n, item)| candidate(item, id, n, printed.as_deref()))
            .collect();
        if !candidates.is_empty() {
            dto["candidates"] = V::Array(candidates);
        }
    }
    if let Some(kind) = kind.as_deref() {
        let has_choices = dto.get("candidates").is_some();
        // An unavailable label and a set of ambiguous printed pages have no
        // primary destination. Their source document is not an auxiliary target.
        if kind == "unavailable"
            || (kind == "auxiliary"
                && has_choices
                && printed.is_some()
                && dto["candidates"][0]["target"]["type"] != "auxiliary")
        {
            dto.as_object_mut().unwrap().remove("target");
        }
        dto["previewKind"] = json!(match kind {
            "unavailable" => "unavailable",
            _ if has_choices => "candidates",
            "image" => "image",
            "excerpt" | "text" | "chapter" if printed.is_some() => "excerpt",
            _ => "definition",
        });
    }
    if hidden {
        redact(dto);
    } else if present(row, "has_heimu") {
        dto["hasHeimu"] = json!(false);
    }
}

fn source_range(row: &Row<'_>) -> Option<(usize, usize)> {
    let (a, b) = if present(row, "source_start_utf16") || present(row, "source_end_utf16") {
        ("source_start_utf16", "source_end_utf16")
    } else if present(row, "source_range_start") || present(row, "source_range_end") {
        ("source_range_start", "source_range_end")
    } else {
        ("start_utf16", "end_utf16")
    };
    let start = row.get::<_, usize>(a).ok()?;
    let end = row.get::<_, usize>(b).ok()?;
    (start <= end).then_some((start, end))
}

// An offset may be exactly at the end, but never inside a surrogate pair.
fn boundary(text: &str, offset: usize) -> bool {
    offset == 0
        || text
            .encode_utf16()
            .nth(offset - 1)
            .is_some_and(|u| !(0xd800..=0xdbff).contains(&u))
}

fn anchor(row: &Row<'_>, text: &str) -> Option<V> {
    let start = row.get::<_, usize>("start_utf16").ok()?;
    if !boundary(text, start) {
        return None;
    }
    let label = string(row, "label")?;
    match string(row, "source_kind")?.as_str() {
        "image" => {
            let occurrence = row.get::<_, usize>("slot_occurrence").ok()?;
            Some(json!({"type":"image","label":label,"occurrence":occurrence,"offsetUtf16":start}))
        }
        "point" => Some(json!({"type":"point","label":label,"offsetUtf16":start})),
        "text" => {
            let end = row.get::<_, usize>("end_utf16").ok()?;
            if start >= end || !boundary(text, end) || !matches_label(text, start, end, &label) {
                return None;
            }
            Some(json!({"type":"text","startUtf16":start,"endUtf16":end,"label":label}))
        }
        _ => None,
    }
}

fn channel(row: &Row<'_>, kind: &str, target: &V) -> &'static str {
    let navigation = matches!(
        kind,
        "toc" | "chapter" | "chapter_link" | "title" | "title_link" | "chapter_nav" | "nav"
    );
    if navigation
        && !present(row, "definition_id")
        && matches!(target["type"].as_str(), Some("text" | "chapter"))
        && string(row, "channel").as_deref() == Some("navigation")
    {
        "navigation"
    } else {
        "annotation"
    }
}

fn index_query(db: &Connection) -> Result<Option<rusqlite::CachedStatement<'_>>> {
    let columns = db
        .prepare("PRAGMA table_info(epub_index_entries)")?
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    let Some(chapter) = ["chapter_index", "source_chapter_index", "source_chapter"]
        .into_iter()
        .find(|name| columns.contains(*name))
    else {
        return Ok(None);
    };
    if !columns.contains("book_id") || !columns.contains("generation") {
        return Ok(None);
    }
    if columns.contains("entry_id")
        && columns.contains("chapter_index")
        && columns.contains("source_start_utf16")
    {
        return Ok(Some(db.prepare_cached(
            "SELECT i.*,l.link_id AS source_link
             FROM epub_index_entries i LEFT JOIN epub_links l
               ON l.book_id=i.book_id AND l.generation=i.generation AND l.link_id=i.entry_id
               AND l.chapter_index=i.chapter_index
             WHERE i.book_id=? AND i.generation=? AND i.chapter_index=?
             ORDER BY l.paragraph_index,l.ordinal,i.source_start_utf16,i.entry_id",
        )?));
    }
    let Some(order) = ["ordinal", "source_start_utf16", "start_utf16"]
        .into_iter()
        .find(|name| columns.contains(*name))
    else {
        return Ok(None);
    };
    // Both identifiers are fixed literals, never database or EPUB text.
    Ok(Some(db.prepare_cached(&format!(
        "SELECT * FROM epub_index_entries WHERE book_id=? AND generation=? AND {chapter}=? ORDER BY {order},term"
    ))?))
}

fn checked_target(mut value: V) -> Option<V> {
    let kind = value["type"].as_str()?;
    if kind == "auxiliary" {
        value["documentKey"].as_str().filter(|s| !s.is_empty())?;
    } else {
        value["chapterKey"].as_str().filter(|s| !s.is_empty())?;
        value["chapterIndex"].as_u64()?;
    }
    let fields: &[&str] = match kind {
        "chapter" => &["type", "chapterKey", "chapterIndex"],
        "text" if value["paragraphIndex"].is_u64() && value["startUtf16"].is_u64() => &[
            "type",
            "chapterKey",
            "chapterIndex",
            "paragraphIndex",
            "startUtf16",
            "exact",
        ],
        "image" if value["occurrence"].is_u64() => &[
            "type",
            "chapterKey",
            "chapterIndex",
            "occurrence",
            "alt",
            "caption",
        ],
        "auxiliary" => &["type", "documentKey", "fragment"],
        _ => return None,
    };
    value
        .as_object_mut()?
        .retain(|key, _| fields.contains(&key.as_str()));
    Some(value)
}

// The importer originally serialized a flat target plus preview fields.
// Restrict both shapes to the public target union at the IPC boundary.
fn candidate(item: V, id: &str, n: usize, printed: Option<&str>) -> Option<V> {
    let target = checked_target(item.get("target").unwrap_or(&item).clone())?;
    let label = item["printedPageLabel"].as_str().or(printed);
    let title = item["label"].as_str().or(label).unwrap_or("预览");
    let mut value = json!({
        "id":format!("{id}:{n}"), "label":title, "target":target,
        "previewKind":if target["type"] == "image" { "image" } else { "excerpt" }
    });
    if let Some(label) = label {
        value["printedPageLabel"] = json!(label);
    }
    if let Some(excerpt) = item["excerpt"].as_str() {
        value["excerpt"] = json!(excerpt);
    }
    if target["type"] == "image" {
        value["imageOccurrence"] = target["occurrence"].clone();
    }
    Some(value)
}

fn index_entries(
    query: &mut rusqlite::CachedStatement<'_>,
    book: &str,
    generation: u64,
    chapter: u64,
    paragraphs: &[V],
) -> Result<V> {
    // Only join references that passed the spine, generation and UTF-16 checks.
    let mut refs = HashMap::new();
    for (p, paragraph) in paragraphs.iter().enumerate() {
        for r in paragraph["inlineRefs"].as_array().into_iter().flatten() {
            if let Some(id) = r["id"].as_str() {
                refs.insert(id, (p, r));
            }
        }
    }
    let mut rows = query.query(params![book, generation, chapter])?;
    let mut entries = Vec::<V>::new();
    let mut groups = HashMap::new();
    while let Some(row) = rows.next()? {
        let Some(term) = string(row, "term").filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let Some((start, end)) = source_range(row) else {
            continue;
        };
        let id = string(row, "entry_id")
            .unwrap_or_else(|| format!("index-{chapter}-{start}-{end}-{}", entries.len()));
        let source = refs.get(id.as_str()).copied();
        if present(row, "source_link") && source.is_none() {
            continue;
        }
        let paragraph = source
            .map(|(p, _)| p)
            .or_else(|| row.get("paragraph_index").ok());
        let concealed = term.contains("[黑幕]")
            || paragraph
                .and_then(|p| paragraphs.get(p))
                .is_some_and(|p| p["hasHeimu"] == true);
        // Standalone rows have no demonstrated common source. Do not merge
        // homonyms or duplicate subentries solely because their labels match.
        let key = (
            paragraph,
            term.clone(),
            paragraph.is_none().then_some(id.clone()),
        );
        let position = *groups.entry(key).or_insert_with(|| {
            let mut entry = json!({"id":id, "term":term, "pages":[]});
            if concealed {
                let prefix = term.chars().take_while(|&c| c == '—').collect::<String>();
                entry["term"] = json!(format!("{prefix}[黑幕]"));
                entry["hasHeimu"] = json!(true);
            }
            if let Some(p) = paragraph {
                entry["paragraphIndex"] = json!(p);
            }
            entries.push(entry);
            entries.len() - 1
        });
        let entry = &mut entries[position];
        let label = string(row, "printed_label").or_else(|| string(row, "printed_page_label"));
        let Some(label) = label.filter(|s| !s.trim().is_empty()) else {
            if !concealed && let Some(text) = string(row, "context_excerpt") {
                let lower = text.to_ascii_lowercase();
                if let Some(prefix) = ["另见", "另見", "参见", "參見", "see also "]
                    .into_iter()
                    .find(|p| lower.starts_with(*p))
                {
                    let other = text[prefix.len()..].trim_start_matches([' ', '：', ':']);
                    if !other.is_empty() && !other.contains("[黑幕]") {
                        entry["seeAlso"] = json!([other]);
                    }
                }
            }
            continue;
        };
        let mut page = json!({"printedPageLabel":label});
        if let Some((_, reference)) = source {
            for field in [
                "definitionId",
                "previewKind",
                "target",
                "candidates",
                "hasHeimu",
            ] {
                if let Some(value) = reference.get(field) {
                    page[field] = value.clone();
                }
            }
        } else {
            // Legacy index-only snapshots can carry a serialized target.
            let destination = match string(row, "target_json") {
                Some(raw) => serde_json::from_str(&raw).ok().and_then(checked_target),
                None => target(row),
            };
            if let Some(destination) = destination {
                page["target"] = destination;
            }
            preview(row, &mut page);
            let fields = page.as_object_mut().unwrap();
            fields.remove("sourceRange");
            fields.remove("targetOccurrence");
        }
        if concealed {
            redact(&mut page);
        }
        entry["pages"].as_array_mut().unwrap().push(page);
    }
    Ok(nest_index_entries(entries))
}

// Only attach a printed subentry if its immediate parent exists. Keeping the
// open ancestry in source order avoids grouping by term or sorting link IDs.
fn nest_index_entries(entries: Vec<V>) -> V {
    let mut roots = Vec::new();
    let mut path: Vec<usize> = Vec::new();
    for entry in entries {
        let depth = entry["term"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take_while(|&c| c == '—')
            .count();
        if depth > path.len() {
            path.clear();
        } else {
            path.truncate(depth);
        }
        let mut siblings: &mut Vec<V> = &mut roots;
        for &index in &path {
            let parent = &mut siblings[index];
            if parent.get("subentries").is_none() {
                parent["subentries"] = json!([]);
            }
            siblings = parent["subentries"].as_array_mut().unwrap();
        }
        path.push(siblings.len());
        siblings.push(entry);
    }
    V::Array(roots)
}

// The caller holds a read snapshot covering both the spine and the published
// generation. Only the requested chapters' definitions cross the IPC boundary.
pub(super) fn attach(p: &Partition, book: &str, generation: u64, chapters: &mut [V]) -> Result<()> {
    attach_generation(&p.db, book, generation, chapters)
}

fn attach_generation(
    db: &Connection,
    book: &str,
    generation: u64,
    chapters: &mut [V],
) -> Result<()> {
    let current: u64 = db.query_row(
        "SELECT semantic_generation FROM local_books WHERE id=?",
        [book],
        |r| r.get(0),
    )?;
    let mut links = db.prepare_cached(
        "SELECT l.*, x.occurrence AS slot_occurrence,
                EXISTS(SELECT 1 FROM spine_items t WHERE t.book_id=l.book_id
                       AND t.ordinal=l.target_chapter) AS valid_chapter
         FROM epub_links l JOIN spine_items s ON s.id=l.spine_id
            AND s.book_id=l.book_id AND s.ordinal=l.chapter_index
         LEFT JOIN spine_image_slots x ON l.source_kind='image' AND x.spine_id=l.spine_id
            AND x.occurrence=l.image_occurrence AND x.paragraph_index=l.paragraph_index
            AND coalesce(x.offset_utf16,0)=l.start_utf16
         WHERE l.book_id=? AND l.generation=? AND l.chapter_index=?
         ORDER BY l.paragraph_index,l.ordinal",
    )?;
    let mut body = db.prepare_cached(
        "SELECT * FROM epub_definitions WHERE book_id=? AND generation=? AND definition_id=?",
    )?;
    let mut entries = index_query(db)?;
    for ch in chapters {
        let index = ch["index"].as_u64().context("chapter index")?;
        let active = generation != 0
            && generation == current
            && ch["semanticGeneration"]
                .as_u64()
                .is_none_or(|n| n == generation);
        ch["semanticGeneration"] = json!(current);
        ch["indexEntries"] = json!([]);
        ch["annotationBodies"] = json!({});
        for para in ch["paragraphs"].as_array_mut().context("paragraphs")? {
            para["inlineRefs"] = json!([]);
        }
        if !active {
            continue;
        }
        let mut bodies = json!({});
        let paragraphs = ch["paragraphs"].as_array_mut().context("paragraphs")?;
        let mut rows = links.query(params![book, generation, index])?;
        while let Some(row) = rows.next()? {
            let Some(para) = row
                .get::<_, usize>("paragraph_index")
                .ok()
                .and_then(|i| paragraphs.get_mut(i))
            else {
                continue;
            };
            let Some(anchor) = para["text"].as_str().and_then(|text| anchor(row, text)) else {
                continue;
            };
            let Some(destination) = target(row) else {
                continue;
            };
            let kind: String = row.get("kind")?;
            let channel = channel(row, &kind, &destination);
            if channel == "navigation" && !row.get::<_, bool>("valid_chapter")? {
                continue;
            }
            let mut reference = json!({
                "id":row.get::<_,String>("link_id")?, "generation":generation,
                "channel":channel, "kind":kind, "anchor":anchor, "target":destination
            });
            if channel == "annotation" {
                preview(row, &mut reference);
            }
            for (field, column) in [
                ("groupId", "group_id"),
                ("seriesKey", "series_key"),
                ("presentation", "presentation"),
            ] {
                if let Some(s) = string(row, column) {
                    reference[field] = json!(s);
                }
            }
            if let Some(id) = string(row, "definition_id") {
                if bodies.get(&id).is_none() {
                    let mut definitions = body.query(params![book, generation, id])?;
                    let Some(def) = definitions.next()? else {
                        continue;
                    };
                    let Some(destination) = target(def) else {
                        continue;
                    };
                    let mut dto = json!({
                        "id":id, "body":def.get::<_,String>("body_text")?,
                        "truncated":def.get::<_,bool>("truncated")?, "target":destination
                    });
                    preview(def, &mut dto);
                    // Printed index locators own their definitions. Do not
                    // mask a shared footnote because one source is covered.
                    if kind == "index" && para["hasHeimu"] == true {
                        redact(&mut dto);
                    }
                    bodies[&id] = dto;
                }
                if bodies[&id]["hasHeimu"] == true || para["hasHeimu"] == true {
                    redact(&mut reference);
                } else if bodies[&id]["hasHeimu"] == false && reference.get("hasHeimu").is_none() {
                    reference["hasHeimu"] = json!(false);
                }
                reference["definitionId"] = json!(id);
            }
            para["inlineRefs"]
                .as_array_mut()
                .context("inline references")?
                .push(reference);
        }
        if let Some(query) = entries.as_mut() {
            let values = index_entries(query, book, generation, index, paragraphs)?;
            ch["indexEntries"] = values;
        }
        ch["annotationBodies"] = bodies;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE local_books(id TEXT PRIMARY KEY,semantic_generation INTEGER);
             INSERT INTO local_books VALUES('b',7);
             CREATE TABLE spine_items(id TEXT PRIMARY KEY,book_id TEXT,ordinal INTEGER);
             INSERT INTO spine_items VALUES('s','b',0),('other','b',1);
             CREATE TABLE spine_image_slots(spine_id TEXT,occurrence INTEGER,paragraph_index INTEGER,offset_utf16 INTEGER);
             INSERT INTO spine_image_slots VALUES('s',9,0,2),('s',10,1,NULL);"
        )?;
        db.execute_batch(include_str!("../../crates/ps_db/src/semantics.sql"))?;
        Ok(db)
    }

    fn chapter(db: &Connection, generation: u64) -> Result<V> {
        let mut chapters = [json!({"index":0,"paragraphs":[{"text":"🌸A"},{"text":""}]})];
        attach_generation(db, "b", generation, &mut chapters)?;
        Ok(chapters[0].take())
    }

    #[test]
    fn image_definition_and_index_preserve_occurrence_and_preview() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "ALTER TABLE epub_definitions ADD COLUMN target_occurrence INTEGER;
             ALTER TABLE epub_definitions ADD COLUMN target_alt TEXT;
             ALTER TABLE epub_definitions ADD COLUMN target_caption TEXT;
             ALTER TABLE epub_links ADD COLUMN target_occurrence INTEGER;
             ALTER TABLE epub_links ADD COLUMN preview_kind TEXT;
             ALTER TABLE epub_links ADD COLUMN original_kind TEXT;
             ALTER TABLE epub_links ADD COLUMN printed_page_label TEXT;
             ALTER TABLE epub_links ADD COLUMN candidates_json TEXT;
             ALTER TABLE epub_links ADD COLUMN has_heimu INTEGER;
             INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,
                body_text,target_chapter_key,target_chapter,target_occurrence,target_alt,target_caption)
                VALUES('b',7,'d','plate','image','Plate I','plate',1,3,'map','north');
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,definition_id,source_kind,start_utf16,end_utf16,label,
                target_document_key,target_chapter_key,target_chapter,target_paragraph,
                target_occurrence,preview_kind,original_kind,printed_page_label,candidates_json,has_heimu)
                VALUES('b',7,'l','s',0,0,0,'navigation','index_reference','d','text',2,3,'A',
                'plate','plate',1,0,3,'image','internal_link','iv','[3]',1);
             CREATE TABLE epub_index_entries(book_id TEXT,generation INTEGER,chapter_index INTEGER,
                ordinal INTEGER,term TEXT,printed_label TEXT,source_start_utf16 INTEGER,
                source_end_utf16 INTEGER,is_range_end INTEGER,target_chapter_key TEXT,
                target_chapter INTEGER,target_occurrence INTEGER,excerpt TEXT);
             INSERT INTO epub_index_entries VALUES
                ('b',7,0,0,'Map','iv',2,3,1,'plate',1,3,'north'),
                ('b',6,0,0,'stale','iii',2,3,0,'plate',1,2,'old'),
                ('b',7,1,0,'other','v',2,3,0,'plate',1,4,'other');"
        )?;
        let ch = chapter(&db, 7)?;
        let r = &ch["paragraphs"][0]["inlineRefs"][0];
        let image = json!({"type":"image","chapterKey":"plate","chapterIndex":1,"occurrence":3});
        assert_eq!(r["target"], image);
        assert_eq!(r["channel"], "annotation");
        assert_eq!(r["targetOccurrence"], 3);
        assert_eq!(r["previewKind"], "image");
        assert_eq!(r["originalKind"], "internal_link");
        assert_eq!(r["printedPageLabel"], "iv");
        assert_eq!(r["sourceRange"], json!({"startUtf16":2,"endUtf16":3}));
        assert!(r.get("candidates").is_none());
        assert_eq!(r["hasHeimu"], true);
        let dest = &ch["annotationBodies"]["d"]["target"];
        assert_eq!(dest["type"], "image");
        assert_eq!(dest["occurrence"], 3);
        assert_eq!(dest["alt"], "map");
        assert_eq!(dest["caption"], "north");
        assert_eq!(
            ch["indexEntries"],
            json!([{
                "id":"index-0-2-3-0","term":"Map",
                "pages":[{"printedPageLabel":"iv","target":image}]
            }])
        );
        let stale = chapter(&db, 6)?;
        assert_eq!(stale["indexEntries"], json!([]));
        assert_eq!(stale["paragraphs"][0]["inlineRefs"], json!([]));
        assert_eq!(stale["annotationBodies"], json!({}));
        Ok(())
    }

    #[test]
    fn index_json_and_explicit_image_occurrence_are_scoped() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            r#"CREATE TABLE epub_index_entries(book_id TEXT,generation INTEGER,source_chapter INTEGER,
                term TEXT,printed_label TEXT,source_start_utf16 INTEGER,source_end_utf16 INTEGER,target_json TEXT);
               INSERT INTO epub_index_entries VALUES ('b',7,0,'A','ii',2,3,
                 '{"type":"auxiliary","documentKey":"notes","fragment":"a","extra":true}');"#
        )?;
        let ch = chapter(&db, 7)?;
        assert_eq!(
            ch["indexEntries"][0]["pages"][0]["target"],
            json!({
                "type":"auxiliary","documentKey":"notes","fragment":"a"
            })
        );
        let dest = db
            .query_row(
                "SELECT 'image' AS target_type, 'k' AS target_chapter_key, 0 AS target_chapter,
               0 AS image_occurrence, 1 AS target_paragraph",
                [],
                |r| Ok(target(r)),
            )?
            .unwrap();
        assert_eq!(
            dest,
            json!({"type":"image","chapterKey":"k","chapterIndex":0,"occurrence":0})
        );
        Ok(())
    }

    #[test]
    fn legacy_icon_uses_its_slot_and_keeps_auxiliary_destination() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,fragment,kind,body_text)
                VALUES('b',7,'d','notes','n','footnote','Note');
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,definition_id,source_kind,start_utf16,image_occurrence,label,
                target_document_key,target_fragment) VALUES
                ('b',7,'a','s',0,0,0,'annotation','footnote','d','image',2,9,'*','notes','n'),
                ('b',7,'b','s',0,1,1,'annotation','footnote','d','image',0,10,'*','notes','n');"
        )?;
        let ch = chapter(&db, 7)?;
        let r = &ch["paragraphs"][0]["inlineRefs"][0];
        let aux = json!({"type":"auxiliary","documentKey":"notes","fragment":"n"});
        assert_eq!(r["target"], aux);
        assert_eq!(r["anchor"]["occurrence"], 9);
        assert!(r.get("targetOccurrence").is_none());
        assert_eq!(
            ch["paragraphs"][1]["inlineRefs"][0]["anchor"]["occurrence"],
            10
        );
        assert_eq!(ch["annotationBodies"]["d"]["target"], aux);
        assert_eq!(ch["annotationBodies"].as_object().unwrap().len(), 1);
        assert_eq!(ch["indexEntries"], json!([]));
        Ok(())
    }

    #[test]
    fn image_preview_uses_v5_columns_and_masks_hidden_choices() -> Result<()> {
        let db = Connection::open_in_memory()?;
        for hidden in [false, true] {
            let dto = db.query_row(
                r#"SELECT 'plate' AS target_chapter_key,1 AS target_chapter,
                    0 AS image_occurrence,'caption' AS image_caption,'alt' AS image_alt,
                    'image' AS preview_kind,? AS has_heimu,
                    '[{"type":"image","chapterKey":"plate","chapterIndex":1,"occurrence":0,
                    "alt":"alt","caption":"caption","excerpt":"excerpt"}]' AS candidates_json"#,
                [hidden],
                |row| {
                    let mut dto = json!({"id":"a","body":"text","target":target(row)});
                    preview(row, &mut dto);
                    Ok(dto)
                },
            )?;
            assert_eq!(dto["hasHeimu"], hidden);
            assert_eq!(dto["image"]["occurrence"], 0);
            assert_eq!(dto["candidates"][0]["target"]["occurrence"], 0);
            if hidden {
                assert_eq!(dto["body"], "[黑幕]");
                assert!(dto["image"].get("alt").is_none());
                assert!(dto["target"].get("caption").is_none());
                assert!(dto["candidates"][0].get("excerpt").is_none());
                assert!(dto["candidates"][0]["target"].get("alt").is_none());
            } else {
                assert_eq!(dto["image"]["alt"], "alt");
                assert_eq!(dto["image"]["caption"], "caption");
            }
        }
        Ok(())
    }

    #[test]
    fn stale_offsets_spines_and_generations_do_not_hide_valid_links() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "ALTER TABLE epub_links ADD COLUMN target_exact TEXT;
             ALTER TABLE epub_links ADD COLUMN candidates_json TEXT;
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,source_kind,start_utf16,end_utf16,image_occurrence,label,
                target_document_key,target_chapter_key,target_chapter,target_paragraph,target_offset_utf16,
                target_exact,candidates_json)
             WITH input(id,gen,spine,p,source,a,b,occ) AS (VALUES
                (0,7,'s',0,'text',2,3,NULL), (1,7,'s',0,'point',3,NULL,NULL),
                (2,7,'s',0,'point',1,NULL,NULL), (3,7,'s',0,'text',2,4,NULL),
                (4,7,'s',0,'text',2,2,NULL), (5,7,'s',0,'point',-1,NULL,NULL),
                (6,7,'s',0,'point',4,NULL,NULL), (7,7,'s',0,'image',2,NULL,10),
                (8,7,'s',0,'image',3,NULL,9), (9,7,'s',0,'image',2,NULL,99),
                (10,7,'s',-1,'point',0,NULL,NULL), (11,7,'s',2,'point',0,NULL,NULL),
                (12,6,'s',0,'point',0,NULL,NULL), (13,7,'other',0,'point',0,NULL,NULL),
                (14,7,'s',0,'text',0,2,NULL))
             SELECT 'b',gen,id,spine,0,p,id,'navigation','cross_reference',source,a,b,occ,'A',
                'k','k',1,0,4,'word','invalid' FROM input;"
        )?;
        let ch = chapter(&db, 7)?;
        let refs = ch["paragraphs"][0]["inlineRefs"].as_array().unwrap();
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0]["channel"], "annotation");
        assert!(refs[0].get("candidates").is_none());
        assert_eq!(
            refs[0]["target"],
            json!({
                "type":"text","chapterKey":"k","chapterIndex":1,
                "paragraphIndex":0,"startUtf16":4,"exact":"word"
            })
        );
        assert_eq!(refs[1]["anchor"]["offsetUtf16"], 3);
        Ok(())
    }
}

#[cfg(all(test, desktop))]
fn write_window_book(path: &Path, a: &str, b: &str) -> Result<()> {
    use std::io::Write;
    let mut z = zip::ZipWriter::new(File::create(path)?);
    for (name, bytes) in [
        (
            "book.opf",
            r#"<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>"#,
        ),
        ("a.xhtml", a),
        ("b.xhtml", b),
    ] {
        z.start_file(name, zip::write::SimpleFileOptions::default())?;
        z.write_all(bytes.as_bytes())?;
    }
    z.finish()?;
    Ok(())
}

#[cfg(all(test, desktop))]
fn published_window(a: &str, b: &str) -> Result<V> {
    let root = tempfile::tempdir()?;
    let mut client = test_client(root.path())?;
    let path = root.path().join("preview.epub");
    write_window_book(&path, a, b)?;
    let book = ps_importer::import(&mut client.personal, &path, ps_importer::Mode::Link)?;
    let result = client.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
    illustrations::wait_for_upgrade(&client.personal, &book);
    Ok(result["chapters"][0].clone())
}

#[cfg(all(test, desktop))]
#[test]
fn published_window_groups_printed_labels_without_inventing_targets() -> Result<()> {
    let chapter = published_window(
        "<html><body class='index'><h1>索引</h1>
         <p>𠮷词条 102–105，105，105</p><p>𠮷词条 999</p><p>甲 另见 乙</p>
         <p>—子项 12</p><p>—子项 12</p></body></html>",
        "<html><body><p>𠮷<span id='page102'/>甲页</p><p id='page103'>乙页</p>
         <p id='page104'>丙页</p><p id='page105'>丁页</p>
         <p id='page12'>卷一</p><p><span role='doc-pagebreak' title='12'/>卷二</p></body></html>",
    )?;
    let entries = chapter["indexEntries"].as_array().unwrap();
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[0]["term"], "𠮷词条");
    assert_eq!(entries[0]["term"], entries[1]["term"]);
    assert_ne!(entries[0]["id"], entries[1]["id"]);
    let pages = &entries[0]["pages"];
    assert_eq!(pages.as_array().unwrap().len(), 3);
    assert_eq!(pages[0]["printedPageLabel"], "102–105");
    assert_eq!(pages[0]["target"]["startUtf16"], 2);
    assert_eq!(pages[0]["hasHeimu"], false);
    assert_eq!(pages[0]["candidates"].as_array().unwrap().len(), 4);
    assert_eq!(pages[0]["candidates"][3]["target"]["paragraphIndex"], 3);
    assert_eq!(pages[0]["candidates"][3]["label"], "105");
    let id = pages[0]["definitionId"].as_str().unwrap();
    assert_eq!(chapter["annotationBodies"][id]["body"], "甲页");
    assert_eq!(pages[1]["printedPageLabel"], pages[2]["printedPageLabel"]);
    assert_ne!(pages[1]["definitionId"], pages[2]["definitionId"]);
    assert!(entries[1]["pages"][0].get("target").is_none());
    assert_eq!(entries[2]["pages"], json!([]));
    assert_eq!(entries[2]["seeAlso"], json!(["乙"]));
    let children = entries[2]["subentries"].as_array().unwrap();
    assert_eq!(children.len(), 2);
    assert_ne!(children[0]["id"], children[1]["id"]);
    for child in children {
        let page = &child["pages"][0];
        assert!(page.get("target").is_none());
        assert_eq!(page["candidates"].as_array().unwrap().len(), 2);
    }
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn published_window_routes_mixed_toc_and_cross_chapter_annotations() -> Result<()> {
    let chapter = published_window(
        "<html><body><nav role='doc-toc'><a href='b.xhtml'>目录项</a>
         <a role='doc-noteref' href='b.xhtml#fn1'>注</a></nav>
         <p>文<a href='b.xhtml'>补充讨论</a><a class='glossref' href='b.xhtml#term'>词</a>
         <a href='b.xhtml#missing'>无效</a><a href='b.xhtml'>下章</a></p></body></html>",
        "<html><body><p>正文</p><aside id='fn1'>注解</aside><p id='term'>释义</p></body></html>",
    )?;
    let refs: Vec<_> = chapter["paragraphs"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|p| p["inlineRefs"].as_array().unwrap())
        .map(|r| {
            (
                r["anchor"]["label"].as_str().unwrap(),
                r["channel"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        refs,
        [
            ("目录项", "navigation"),
            ("注", "annotation"),
            ("补充讨论", "annotation"),
            ("词", "annotation"),
            ("下章", "navigation"),
        ]
    );
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn published_window_keeps_plain_cross_chapter_notes_in_place() -> Result<()> {
    let chapter = published_window(
        "<html><body><p>甲<a href='b.xhtml#fn1'>①</a>乙<a href='b.xhtml#fn1'>①</a>
         <a href='b.xhtml'>补充讨论</a></p></body></html>",
        "<html><body><p>开篇</p><aside id='fn1'>注解</aside></body></html>",
    )?;
    let refs = chapter["paragraphs"][0]["inlineRefs"].as_array().unwrap();
    assert_eq!(refs.len(), 3);
    assert!(refs.iter().all(|r| r["channel"] == "annotation"));
    assert!(refs[0]["definitionId"].is_string());
    assert_eq!(refs[0]["definitionId"], refs[1]["definitionId"]);
    assert_eq!(refs[2]["target"]["type"], "chapter");
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn published_window_hides_complete_segments_before_excerpting() -> Result<()> {
    let chapter = published_window(
        "<html><body class='index'><h1>索引</h1><p>前 10</p><p>后 11</p></body></html>",
        &format!(
            "<html><body><p>[黑幕]<span id='page10'/>隐藏甲</p>
            <p id='page11'>隐藏乙{}[黑幕]</p></body></html>",
            "长".repeat(330)
        ),
    )?;
    let entries = chapter["indexEntries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    for entry in entries {
        let page = &entry["pages"][0];
        assert_eq!(page["hasHeimu"], true);
        assert_eq!(page["candidates"][0]["hasHeimu"], true);
        assert!(page["candidates"][0].get("excerpt").is_none());
        let id = page["definitionId"].as_str().unwrap();
        assert_eq!(chapter["annotationBodies"][id]["body"], "[黑幕]");
    }
    for key in ["indexEntries", "annotationBodies", "paragraphs"] {
        assert!(!chapter[key].to_string().contains("隐藏甲"));
        assert!(!chapter[key].to_string().contains("隐藏乙"));
    }
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn published_window_keeps_groups_ruby_and_deduplicated_references() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut client = test_client(root.path())?;
    let path = root.path().join("style.epub");
    write_window_book(
        &path,
        r##"<html><head><style>
 section.letter > blockquote:first-child { margin-left:3em;margin:1em 5% 2em 7%;padding:1em 2em 3em 4em;padding-right:1em;border:2px dashed #123;border-left:solid 4px;break-inside:avoid;page-break-before:always;break-after:column }
 p[data-x="ok"] {word-spacing:.3em;text-decoration:underline;text-indent:15%;line-height:150%}
 ol{list-style-type:lower-roman} ruby {vertical-align:middle}
 </style></head><body><section class="letter"><blockquote><p data-x="ok">甲<ruby>春<rt>chun</rt></ruby><a href="#fn1">①</a>乙<a href="#fn1">①</a><a href="b.xhtml">下章</a></p><p>第二段</p></blockquote><ol><li>项目</li></ol></section><aside id="fn1">注解</aside></body></html>"##,
        "<html><body><p>秘密开头，直到很长很长一段话写完之后再放一个黑幕标签[黑幕]</p></body></html>",
    )?;
    let book = ps_importer::import(&mut client.personal, &path, ps_importer::Mode::Link)?;
    // Generation counts publications independently of the semantic schema
    // version. Exercise a real refresh on importers starting at generation 1.
    let initial: u64 = client.personal.db.query_row(
        "SELECT semantic_generation FROM local_books WHERE id=?",
        [&book],
        |r| r.get(0),
    )?;
    if initial == 1 {
        ps_importer::upgrade_epub(&client.personal, &book, &mut File::open(&path)?)?;
    }
    let result = client.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
    let chapter = &result["chapters"][0];
    let publisher = &chapter["publisher"];

    let groups = &publisher["layout"]["groups"];
    let styles = &publisher["manifest"]["styles"];
    let paragraphs = &publisher["layout"]["paragraphs"];
    assert_eq!(groups[1]["parentId"], groups[0]["id"]);
    assert_eq!(groups[1]["kind"], "quote");
    assert_eq!(groups[1]["endExclusive"], 2);
    let g = &styles[groups[1]["styleId"].as_str().unwrap()];
    for (key, val) in [
        ("marginLeftPercent", 7.),
        ("marginRightPercent", 5.),
        ("paddingLeft", 4.),
        ("paddingRight", 1.),
        ("paddingTop", 1.),
        ("paddingBottom", 3.),
    ] {
        assert_eq!(g[key].as_f64(), Some(val), "{key}");
    }
    assert_eq!(g["borderLeft"]["style"], "solid");
    assert_eq!(g["borderRight"]["style"], "dashed");
    assert_eq!(g["breakBefore"], "page");
    assert_eq!(g["breakAfter"], "column");
    assert_eq!(g["breakInside"], "avoid");
    assert_eq!(
        styles[groups[2]["styleId"].as_str().unwrap()]["listStyleType"],
        "lower-roman"
    );
    let style = &styles[paragraphs["0"]["styleId"].as_str().unwrap()];
    assert_eq!(style["textDecoration"], "underline");
    assert_eq!(style["wordSpacing"], 0.3);
    assert_eq!(style["textIndentPercent"], 15.);
    assert_eq!(style["relativeLineHeight"], 1.5);
    let ruby = &styles[paragraphs["0"]["runs"][0]["styleId"].as_str().unwrap()];
    assert_eq!(ruby["semanticRole"], "ruby");
    assert_eq!(ruby["verticalAlign"], "middle");
    assert_eq!(chapter["titleMetadata"]["display"], "none");
    assert_eq!(chapter["contentVersion"], 4);
    assert_eq!(chapter["semanticGeneration"], 2);
    let refs = &chapter["paragraphs"][0]["inlineRefs"];
    assert_eq!(refs[0]["channel"], "annotation");
    assert_eq!(refs[0]["definitionId"], refs[1]["definitionId"]);
    assert_eq!(refs[2]["target"]["type"], "chapter");
    assert_eq!(refs[2]["channel"], "navigation");
    assert_eq!(chapter["annotationBodies"].as_object().unwrap().len(), 1);
    assert_eq!(result["toc"][1]["title"], "第 2 章");
    assert!(!result["toc"].to_string().contains("秘密"));
    illustrations::wait_for_upgrade(&client.personal, &book);
    let hidden = client.load_window(&book, &json!({"mode":"chapter","chapterIndex":1}))?;
    assert_eq!(
        hidden["chapters"][0]["titleMetadata"]["source"],
        "generated"
    );
    assert_eq!(hidden["chapters"][0]["paragraphs"][0]["hasHeimu"], true);
    Ok(())
}
