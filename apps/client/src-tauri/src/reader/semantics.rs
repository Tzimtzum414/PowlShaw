use super::*;
use rusqlite::{Connection, Row};
use serde::{Deserialize, Serialize};

mod owners;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReaderDefinitionEvidence {
    ExplicitContainer,
    ReciprocalAnchor,
    BoundedMarker,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderDefinitionRange {
    pub chapter_key: String,
    pub chapter_index: u64,
    pub start_paragraph_index: u64,
    pub start_utf16: u64,
    pub end_paragraph_index: u64,
    pub end_utf16: u64,
    pub evidence: ReaderDefinitionEvidence,
    pub hide_eligible: bool,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderDefinitionFields {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub definition_ranges: Vec<ReaderDefinitionRange>,
    pub definition_range_verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_chapter_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trusted_marker: Option<String>,
}

// The v4 tables are still readable during repair. Look up extension columns
// by name so adding or omitting a preview field does not change row offsets.
fn string(row: &Row<'_>, name: &str) -> Option<String> {
    row.get(name).ok()
}

pub(super) fn present(row: &Row<'_>, name: &str) -> bool {
    row.get_ref(name)
        .is_ok_and(|v| !matches!(v, rusqlite::types::ValueRef::Null))
}

fn auxiliary(row: &Row<'_>) -> Option<V> {
    let doc = string(row, "target_document_key")
        .or_else(|| string(row, "document_key"))
        .filter(|s| !s.trim().is_empty())?;
    let fragment = string(row, "target_fragment").or_else(|| string(row, "fragment"));
    Some(json!({"type":"auxiliary","documentKey":doc,"fragment":fragment}))
}

fn target(row: &Row<'_>) -> Option<V> {
    let explicit = string(row, "target_type").or_else(|| string(row, "target_kind"));
    // A link's image_occurrence identifies the source slot, including on
    // point anchors. Definitions and legacy index rows have no source_kind.
    let kind = if present(row, "target_occurrence") {
        "image"
    } else if let Some(kind) = explicit.as_deref() {
        kind
    } else if present(row, "image_occurrence") && !present(row, "source_kind") {
        "image"
    } else if present(row, "target_paragraph") {
        "text"
    } else if present(row, "target_chapter") || present(row, "target_chapter_key") {
        "chapter"
    } else {
        "auxiliary"
    };
    if kind == "auxiliary" {
        return auxiliary(row);
    }
    let key = string(row, "target_chapter_key").filter(|s| !s.trim().is_empty())?;
    let index = row.get::<_, usize>("target_chapter").ok()?;
    let mut value = json!({"type":kind,"chapterKey":key,"chapterIndex":index});
    match kind {
        "chapter" => {}
        "text" => {
            let paragraph = row.get::<_, usize>("target_paragraph").ok()?;
            value["paragraphIndex"] = json!(paragraph);
            let start = if present(row, "target_start_utf16") {
                row.get::<_, usize>("target_start_utf16").ok()?
            } else if present(row, "target_offset_utf16") {
                row.get::<_, usize>("target_offset_utf16").ok()?
            } else {
                0
            };
            value["startUtf16"] = json!(start);
            if let Ok(end) = row.get::<_, usize>("target_end_utf16")
                && (!present(row, "target_end_paragraph")
                    || row.get::<_, usize>("target_end_paragraph").ok() == Some(paragraph))
                && end >= start
            {
                value["endUtf16"] = json!(end);
            }
            if let Some(exact) = string(row, "target_exact").or_else(|| string(row, "exact")) {
                value["exact"] = json!(exact);
            }
        }
        "image" => {
            let name = if present(row, "target_occurrence") {
                "target_occurrence"
            } else if !present(row, "source_kind") {
                "image_occurrence"
            } else {
                return None;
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
    if let Some(fields) = dto.as_object_mut() {
        fields.remove("paragraphs");
        fields.remove("runs");
        fields.remove("trustedMarker");
    }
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
                for field in ["excerpt", "source", "chapterTitle"] {
                    fields.remove(field);
                }
                fields.insert("label".into(), json!("隐藏内容"));
                fields.remove("printedPageLabel");
                redact(item);
            }
        }
    }
}

fn missing_reason(reason: &str) -> Option<&str> {
    match reason {
        "source_missing" | "definition_missing" | "target_missing" | "ambiguous"
        | "invalid_anchor" | "stale" | "unsupported" | "parse_failed" => Some(reason),
        "missing" => Some("definition_missing"),
        "unavailable" => Some("target_missing"),
        _ => None,
    }
}

fn mark_missing(dto: &mut V, reason: &str) {
    dto["missingReason"] = json!(reason);
    // InlineNote stops expanding candidates on an unavailable parent.
    dto["previewKind"] = if dto.get("candidates").is_some() {
        json!("candidates")
    } else {
        json!("unavailable")
    };
}

fn completeness(dto: &V) -> &'static str {
    if dto.get("missingReason").is_some() {
        if dto.get("candidates").is_some()
            || dto["body"].as_str().is_some_and(|s| !s.trim().is_empty())
        {
            "partial"
        } else {
            "missing"
        }
    } else if dto["truncated"] == true {
        "truncated"
    } else {
        "complete"
    }
}

fn hidden_text(value: &V) -> bool {
    value.as_str().is_some_and(|s| s.contains("[黑幕]"))
}

fn hidden_preview(value: &V) -> bool {
    value["hasHeimu"] == true
        || [
            "body",
            "excerpt",
            "source",
            "chapterTitle",
            "label",
            "printedPageLabel",
        ]
        .iter()
        .any(|k| hidden_text(&value[*k]))
        || ["exact", "alt", "caption"]
            .iter()
            .any(|k| hidden_text(&value["target"][*k]))
}

fn navigation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "toc"
            | "nav"
            | "chapter_nav"
            | "internal_link"
            | "backlink"
            | "page_reference"
            | "index_reference"
    )
}

fn preview(row: &Row<'_>, dto: &mut V) {
    let kind = string(row, "preview_kind");
    let printed = string(row, "printed_page_label");
    if let Some(label) = &printed {
        dto["printedPageLabel"] = json!(label);
    }
    if dto["channel"] == "annotation"
        && let Some(original) = string(row, "original_kind")
        && navigation_kind(&original)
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
    let mut hidden = row.get::<_, bool>("has_heimu").unwrap_or(false) || hidden_preview(dto);
    let reason = string(row, "missing_reason").or_else(|| string(row, "unavailable_reason"));
    let missing = reason
        .as_deref()
        .and_then(missing_reason)
        .or_else(|| kind.as_deref().and_then(missing_reason));
    if let Some(raw) = string(row, "candidates_json")
        && let Ok(V::Array(items)) = serde_json::from_str(&raw)
    {
        hidden |= items
            .iter()
            .any(|v| v["hasHeimu"] == true || v["target"]["hasHeimu"] == true);
        // Links and definitions can both carry the same candidates. Full-body
        // requests address the definition, never the link that opened it.
        let definition = definition_id(row);
        let id = definition
            .as_deref()
            .or_else(|| dto["id"].as_str())
            .unwrap_or_default();
        let candidates: Vec<_> = items
            .into_iter()
            .take(128)
            .enumerate()
            .filter_map(|(n, item)| candidate(item, id, n, printed.as_deref()))
            .collect();
        // Older importers also serialize a single unresolved locator as its
        // own candidate. That is a missing preview, not a choice of targets.
        let unresolved = missing.is_some()
            && candidates.len() == 1
            && candidates[0]["previewKind"] == "unavailable";
        if !candidates.is_empty() && !unresolved {
            hidden |= candidates.iter().any(hidden_preview);
            dto["candidates"] = V::Array(candidates);
        }
    }
    let choices = dto.get("candidates").is_some();
    // Unresolved printed labels can carry the index document itself. This
    // is not a destination. Keep actual fragments and all proven locations.
    if printed.is_some()
        && dto["target"]["type"] == "auxiliary"
        && dto["target"]["fragment"].as_str().is_none_or(str::is_empty)
        && (missing.is_some() || (choices && dto["candidates"][0]["target"]["type"] != "auxiliary"))
    {
        dto.as_object_mut().unwrap().remove("target");
    }
    if let Some(reason) = missing {
        mark_missing(dto, reason);
    } else if choices {
        dto["previewKind"] = json!("candidates");
    } else if let Some(kind) = kind.as_deref() {
        match kind {
            "candidates" => mark_missing(dto, "parse_failed"),
            "image" if dto["target"]["type"] != "image" => mark_missing(dto, "target_missing"),
            "image" => dto["previewKind"] = json!("image"),
            "excerpt" | "text" | "chapter" if printed.is_some() => {
                dto["previewKind"] = json!("excerpt")
            }
            _ => dto["previewKind"] = json!("definition"),
        }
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

fn anchor(row: &Row<'_>, text: &str) -> Option<V> {
    let kind = string(row, "source_kind")?;
    let label = string(row, "label")?;
    let start = if kind == "image" && !present(row, "start_utf16") {
        if !present(row, "slot_offset") {
            // A legacy slot without an offset is traceable, but cannot be
            // placed at a guessed position within the paragraph.
            let occurrence = row.get::<_, usize>("slot_occurrence").ok()?;
            return Some(json!({"type":"image","label":label,"occurrence":occurrence}));
        }
        row.get::<_, usize>("slot_offset").ok()?
    } else {
        row.get::<_, usize>("start_utf16").ok()?
    };
    if !positions::is_boundary(text, start) {
        return None;
    }
    match kind.as_str() {
        "image" => {
            let occurrence = row.get::<_, usize>("slot_occurrence").ok()?;
            Some(json!({"type":"image","label":label,"occurrence":occurrence,"offsetUtf16":start}))
        }
        "point" => {
            let mut point = json!({"type":"point","label":label,"offsetUtf16":start});
            if let Ok(occurrence) = row.get::<_, usize>("slot_occurrence") {
                point["occurrence"] = json!(occurrence);
            }
            Some(point)
        }
        "text" => {
            let end = row.get::<_, usize>("end_utf16").ok()?;
            if start >= end
                || !positions::is_boundary(text, end)
                || !matches_label(text, start, end, &label)
            {
                return None;
            }
            Some(json!({"type":"text","startUtf16":start,"endUtf16":end,"label":label}))
        }
        _ => None,
    }
}

fn compatible(stamp: &V, latest: i64) -> bool {
    stamp.is_null() || stamp.as_i64().is_some_and(|v| (0..=latest).contains(&v))
}

// Kind selects the inline artwork. Semantic describes the annotation action.
fn normalize_icons(para: &mut V) {
    for slot in para
        .get_mut("inlineImages")
        .and_then(V::as_array_mut)
        .into_iter()
        .flatten()
    {
        if !matches!(slot["kind"].as_str(), Some("note-icon" | "note-marker"))
            || !compatible(
                &slot["classifierVersion"],
                ps_importer::EPUB_CLASSIFIER_VERSION,
            )
        {
            continue;
        }
        slot["kind"] = json!("note-icon");
        if slot["semantic"] == "note-icon"
            || (slot["semantic"].is_null()
                && (slot["imageSemantic"].is_null()
                    || slot["imageSemantic"] == "note-marker"
                    || slot["imageSemantic"] == "note-icon"))
        {
            slot["semantic"] = json!("note-marker");
        }
        if slot["imageSemantic"] == "note-icon" {
            slot["imageSemantic"] = json!("note-marker");
        }
    }
}

fn channel(row: &Row<'_>, kind: &str, target: &V) -> &'static str {
    // Some older imports stored a TOC link as an annotation, even for a cover.
    let navigation = matches!(kind, "toc" | "chapter_nav" | "nav")
        || (matches!(kind, "chapter" | "chapter_link" | "title" | "title_link")
            && string(row, "channel").as_deref() == Some("navigation"));
    if navigation
        && definition_id(row).is_none()
        && matches!(target["type"].as_str(), Some("text" | "chapter" | "image"))
    {
        "navigation"
    } else {
        "annotation"
    }
}

fn definition_id(row: &Row<'_>) -> Option<String> {
    string(row, "definition_id").filter(|id| !id.trim().is_empty())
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
        value["documentKey"]
            .as_str()
            .filter(|s| !s.trim().is_empty())?;
    } else {
        value["chapterKey"]
            .as_str()
            .filter(|s| !s.trim().is_empty())?;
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
            "endUtf16",
            "exact",
        ],
        "image" if value["occurrence"].is_u64() => &[
            "type",
            "chapterKey",
            "chapterIndex",
            "occurrence",
            "paragraphIndex",
            "offsetUtf16",
            "alt",
            "caption",
        ],
        "auxiliary" => &["type", "documentKey", "fragment"],
        _ => return None,
    };
    let start = value["startUtf16"].as_u64();
    value.as_object_mut()?.retain(|key, v| {
        fields.contains(&key.as_str())
            && match key.as_str() {
                "endUtf16" => v.as_u64().is_some_and(|end| Some(end) >= start),
                "paragraphIndex" | "offsetUtf16" => v.is_u64(),
                "fragment" => v.is_string() || v.is_null(),
                "alt" | "caption" | "exact" => v.is_string(),
                _ => true,
            }
    });
    Some(value)
}

// The importer originally serialized a flat target plus preview fields.
// Restrict both shapes to the public target union at the IPC boundary.
fn candidate(item: V, id: &str, n: usize, printed: Option<&str>) -> Option<V> {
    let raw = item.get("target").unwrap_or(&item);
    let reason = ["missingReason", "previewKind", "status"]
        .into_iter()
        .find_map(|k| item[k].as_str().and_then(missing_reason))
        .or_else(|| raw["type"].as_str().and_then(missing_reason));
    let target = if matches!(raw["type"].as_str(), Some("unavailable" | "missing")) {
        // Missing previews can still identify a document fragment. Never
        // promote an unresolved printed page to its index's own document.
        if printed.is_some() && raw["fragment"].as_str().is_none_or(str::is_empty) {
            return None;
        }
        checked_target(
            json!({"type":"auxiliary","documentKey":raw["documentKey"],"fragment":raw["fragment"]}),
        )?
    } else {
        checked_target(raw.clone())?
    };
    let label = item["printedPageLabel"].as_str().or(printed);
    let title = item["label"]
        .as_str()
        .or(label)
        .or_else(|| item["chapterTitle"].as_str())
        .or_else(|| item["source"].as_str())
        .unwrap_or("预览");
    let mut value = json!({
        "id":format!("{id}:{n}"), "label":title, "target":target,
        "previewKind":if target["type"] == "image" { "image" } else { "excerpt" }
    });
    if let Some(label) = label {
        value["printedPageLabel"] = json!(label);
    }
    for field in ["excerpt", "body", "source", "chapterTitle"] {
        if let Some(text) = item[field].as_str().filter(|s| !s.trim().is_empty()) {
            value[field] = json!(text);
        }
    }
    if let Some(truncated) = item["truncated"].as_bool() {
        value["truncated"] = json!(truncated);
    }
    if let Some(resolution @ ("confirmed" | "ambiguous" | "unavailable")) =
        item["resolution"].as_str()
    {
        value["resolution"] = json!(resolution);
        value["definitionRangeVerified"] = json!(false);
        // Candidate JSON is preview data. Only published rows can authorize hiding.
        if let Some(raw) = item.get("ranges").or_else(|| item.get("definitionRanges"))
            && let Ok(mut ranges) = Vec::<ReaderDefinitionRange>::deserialize(raw)
        {
            ranges.retain(ReaderDefinitionRange::is_positive);
            for range in &mut ranges {
                range.hide_eligible = false;
            }
            if !ranges.is_empty() {
                value["definitionRanges"] = json!(ranges);
            }
        }
    }
    if let Some(reason) = reason {
        mark_missing(&mut value, reason);
    } else if item["previewKind"] == "definition" || value.get("body").is_some() {
        value["previewKind"] = json!("definition");
    }
    value["completeness"] = json!(completeness(&value));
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
                "missingReason",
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

// One row per definition for both the window and full body readers. The v6
// table can also exist for a book still carrying v3 semantics after migration.
pub(super) const DEFINITION_SQL: &str =
    "SELECT d.*, b.semantic_version AS reader_semantic_version,
       EXISTS(SELECT 1 FROM spine_items t WHERE t.book_id=d.book_id
         AND t.ordinal=d.target_chapter AND coalesce(t.stable_chapter_key,t.href)=d.target_chapter_key)
         AS valid_owner,
       CASE WHEN b.semantic_version>=4 AND d.generation>0 THEN (
         SELECT json_group_array(json_object(
           'chapterKey',chapter_key,'chapterIndex',chapter_index,
           'startParagraphIndex',start_paragraph,'startUtf16',start_utf16,
           'endParagraphIndex',end_paragraph,'endUtf16',end_utf16,
           'evidence',evidence,'hideEligible',json(CASE hide_eligible WHEN 1 THEN 'true' ELSE 'false' END)))
         FROM (
           SELECT r.* FROM epub_definition_ranges r
           JOIN spine_items s ON s.book_id=r.book_id AND s.ordinal=r.chapter_index
             AND coalesce(s.stable_chapter_key,s.href)=r.chapter_key
           WHERE r.book_id=d.book_id AND r.generation=d.generation AND r.definition_id=d.definition_id
           ORDER BY r.ordinal
         )
       ) END AS reader_ranges
     FROM epub_definitions d JOIN local_books b ON b.id=d.book_id AND b.semantic_generation=d.generation
     WHERE d.book_id=? AND d.generation=? AND d.definition_id=?";

// The repair path can open a database before the v6 table has been installed.
const LEGACY_DEFINITION_SQL: &str =
    "SELECT d.*, b.semantic_version AS reader_semantic_version,
       EXISTS(SELECT 1 FROM spine_items t WHERE t.book_id=d.book_id
       AND t.ordinal=d.target_chapter AND coalesce(t.stable_chapter_key,t.href)=d.target_chapter_key)
       AS valid_owner FROM epub_definitions d
     JOIN local_books b ON b.id=d.book_id AND b.semantic_generation=d.generation
     WHERE d.book_id=? AND d.generation=? AND d.definition_id=?";

// Only literal runs can cross the reader port. Ignore malformed optional
// formatting without losing the definition's plain text.
fn literal_runs(value: &V) -> Option<V> {
    let mut runs = Vec::new();
    for run in value.as_array()? {
        let kind = run["type"].as_str()?;
        match kind {
            "break" => runs.push(json!({"type":"break"})),
            "text" | "em" | "strong" | "sup" | "sub" => {
                let text = run["text"].as_str()?;
                if text.contains('<') {
                    return None;
                }
                runs.push(json!({"type":kind,"text":text}));
            }
            _ => return None,
        }
    }
    Some(V::Array(runs))
}

fn stored_content(row: &Row<'_>, dto: &mut V) {
    if let Some(raw) = string(row, "body_runs_json")
        && let Ok(runs) = serde_json::from_str::<V>(&raw)
    {
        if runs.to_string().contains("[黑幕]") {
            return redact(dto);
        }
        if let Some(runs) = literal_runs(&runs) {
            dto["runs"] = runs;
        }
    }
    let Some(raw) = string(row, "paragraphs_json") else {
        return;
    };
    let Ok(items) = serde_json::from_str::<Vec<V>>(&raw) else {
        return;
    };
    let mut paragraphs = Vec::new();
    for item in items {
        if item["hasHeimu"] == true || item.to_string().contains("[黑幕]") {
            return redact(dto);
        }
        let Some(text) = item["text"].as_str() else {
            continue;
        };
        let mut paragraph = json!({"text":text});
        if let Some(index) = item["paragraphIndex"].as_u64() {
            paragraph["paragraphIndex"] = json!(index);
        }
        if let Some(runs) = literal_runs(&item["runs"]) {
            paragraph["runs"] = runs;
        }
        paragraphs.push(paragraph);
    }
    if !paragraphs.is_empty() {
        if dto["body"].as_str().is_some_and(|s| s.trim().is_empty()) {
            dto["body"] = json!(
                paragraphs
                    .iter()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n\n")
            );
        }
        dto["paragraphs"] = V::Array(paragraphs);
    }
}

fn annotation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "footnote"
            | "endnote"
            | "citation"
            | "glossary"
            | "annotation"
            | "index"
            | "cross_reference"
            | "reference"
    )
}

pub(super) fn definition(row: &Row<'_>, id: &str) -> Result<V> {
    let mut dto = json!({
        "id":id, "body":row.get::<_,String>("body_text")?,
        "semanticGeneration":row.get::<_,u64>("generation")?,
        "truncated":row.get::<_,bool>("truncated")?
    });
    let kind = row.get_ref("kind")?.as_str()?;
    if annotation_kind(kind) {
        dto["kind"] = json!(kind);
    }
    if let Some(destination) = target(row).or_else(|| auxiliary(row)) {
        dto["target"] = destination;
    }
    stored_content(row, &mut dto);
    preview(row, &mut dto);
    let is_note =
        matches!(kind, "footnote" | "endnote" | "annotation") || present(row, "backlinks_json");
    if is_note {
        dto["backlinks"] = V::Array(
            string(row, "backlinks_json")
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default(),
        );
    }
    // This exact legacy index diagnostic was persisted as body_text. It
    // belongs to the recovery UI, never to selection or copy.
    if dto["previewKind"] == "unavailable"
        && dto.get("printedPageLabel").is_some()
        && dto["body"] == "未找到可靠的印刷页码对应位置，无法预览。"
    {
        dto["body"] = json!("");
    }
    if dto["body"].as_str().is_some_and(|s| s.trim().is_empty())
        && dto["target"]["type"] != "image"
        && dto.get("candidates").is_none()
        && dto.get("missingReason").is_none()
    {
        mark_missing(&mut dto, "definition_missing");
    }
    dto["completeness"] = match string(row, "completeness").as_deref() {
        Some("partial") => json!("partial"),
        Some("truncated") => {
            dto["truncated"] = json!(true);
            json!("truncated")
        }
        _ => json!(completeness(&dto)),
    };
    if is_note {
        project_definition_fields(row, &mut dto)?;
    }
    Ok(dto)
}

impl ReaderDefinitionRange {
    fn is_positive(&self) -> bool {
        !self.chapter_key.trim().is_empty()
            && (self.start_paragraph_index, self.start_utf16)
                < (self.end_paragraph_index, self.end_utf16)
    }

    fn location(&self) -> V {
        json!({
            "chapterKey":self.chapter_key, "chapterIndex":self.chapter_index,
            "startParagraphIndex":self.start_paragraph_index, "startUtf16":self.start_utf16,
            "endParagraphIndex":self.end_paragraph_index, "endUtf16":self.end_utf16,
        })
    }
}

fn project_definition_fields(row: &Row<'_>, dto: &mut V) -> Result<()> {
    let version = row
        .get::<_, i64>("reader_semantic_version")
        .unwrap_or_default();
    if (3..=ps_importer::EPUB_SEMANTIC_VERSION).contains(&version) {
        dto["semanticVersion"] = json!(version);
    }
    let mut fields = ReaderDefinitionFields::default();
    if (4..=ps_importer::EPUB_SEMANTIC_VERSION).contains(&version)
        && let Some(raw) = string(row, "reader_ranges")
    {
        // A malformed optional range must not take down the ordinary preview.
        fields.definition_ranges = serde_json::from_str(&raw).unwrap_or_default();
        fields
            .definition_ranges
            .retain(ReaderDefinitionRange::is_positive);
    }
    let stored = string(row, "resolution");
    let resolution = if dto.get("candidates").is_some() || stored.as_deref() == Some("ambiguous") {
        "ambiguous"
    } else if fields.definition_ranges.is_empty()
        || dto.get("printedPageLabel").is_some()
        || dto.get("missingReason").is_some()
        || !matches!(stored.as_deref(), None | Some("confirmed"))
    {
        "unavailable"
    } else {
        "confirmed"
    };
    fields.resolution = Some(resolution.into());
    for range in &mut fields.definition_ranges {
        range.hide_eligible &= resolution == "confirmed" && dto["hasHeimu"] != true;
        fields.definition_range_verified |= range.hide_eligible;
    }
    let metadata = |name| string(row, name).filter(|value| !value.trim().is_empty());
    fields.owner_chapter_key = fields
        .definition_ranges
        .first()
        .map(|range| range.chapter_key.clone())
        .or_else(|| metadata("owner_chapter_key"));
    fields.owner_node_id = metadata("owner_node_id");
    if resolution == "confirmed" && dto["hasHeimu"] != true {
        fields.trusted_marker = metadata("trusted_marker");
    }
    // A jump can land before the marker or even in a different chapter.
    // Never merge disjoint spans into one location that covers intervening text.
    if resolution == "confirmed" {
        if let [range] = fields.definition_ranges.as_slice() {
            dto["definitionLocation"] = range.location();
        }
    } else if resolution != "ambiguous"
        && fields.definition_ranges.is_empty()
        && let Some(location) = definition_location(row, dto)
    {
        dto["definitionLocation"] = location;
    }
    if let V::Object(metadata) = serde_json::to_value(fields)? {
        dto.as_object_mut()
            .context("definition object")?
            .extend(metadata);
    }
    Ok(())
}

// A v4/v5 database destination is a point unless the publisher recorded a range.
// A preview may omit a marker, contain formatting or be clipped. Its length
// and the next note's position say nothing about the end of this definition.
fn definition_location(row: &Row<'_>, dto: &V) -> Option<V> {
    let target = &dto["target"];
    if target["type"] != "text"
        || dto.get("candidates").is_some()
        || !row.get::<_, bool>("valid_owner").ok()?
    {
        return None;
    }
    if let Some(raw) = string(row, "definition_location_json") {
        // Old JSON may contain extra fields. Only copy the six coordinates.
        let location: V = serde_json::from_str(&raw).ok()?;
        let paragraph = location["startParagraphIndex"].as_u64()?;
        let start = location["startUtf16"].as_u64()?;
        let end_paragraph = location["endParagraphIndex"].as_u64()?;
        let end = location["endUtf16"].as_u64()?;
        if location["chapterKey"] != target["chapterKey"]
            || location["chapterIndex"] != target["chapterIndex"]
            || (end_paragraph, end) <= (paragraph, start)
        {
            return None;
        }
        return Some(json!({
            "chapterKey":target["chapterKey"], "chapterIndex":target["chapterIndex"],
            "startParagraphIndex":paragraph, "startUtf16":start,
            "endParagraphIndex":end_paragraph, "endUtf16":end,
        }));
    }
    // A printed locator alone supplies no definition span. An explicit,
    // owner-checked location above remains display-only, never verified.
    if dto.get("printedPageLabel").is_some() {
        return None;
    }
    let paragraph = target["paragraphIndex"].as_u64()?;
    let start = target["startUtf16"].as_u64()?;
    let end_paragraph = if present(row, "target_end_paragraph") {
        row.get::<_, u64>("target_end_paragraph").ok()?
    } else {
        paragraph
    };
    let end = if present(row, "target_end_utf16") {
        row.get::<_, u64>("target_end_utf16").ok()?
    } else if !present(row, "target_end_paragraph")
        && dto["truncated"] != true
        && dto.get("missingReason").is_none()
    {
        // Older readers display this point even in an upgraded database.
        // Only the unavailable, unverified branch above can reach it.
        return Some(json!({
            "chapterKey":target["chapterKey"], "chapterIndex":target["chapterIndex"],
            "startParagraphIndex":paragraph, "startUtf16":start,
            "endParagraphIndex":paragraph, "endUtf16":start,
        }));
    } else {
        return None;
    };
    if (end_paragraph, end) <= (paragraph, start) {
        return None;
    }
    Some(
        json!({"chapterKey":target["chapterKey"], "chapterIndex":target["chapterIndex"],
        "startParagraphIndex":paragraph,"startUtf16":start,
        "endParagraphIndex":end_paragraph,"endUtf16":end}),
    )
}

// Resolve the reverse edges of this window only. Group by source so a compressed
// chapter is inflated at most once, without opening its images or a second window.
fn attach_backlinks(
    db: &Connection,
    book: &str,
    generation: u64,
    chapter: &V,
    bodies: &mut V,
) -> Result<()> {
    let mut ids = Vec::new();
    let mut saved = Vec::new();
    for (id, body) in bodies.as_object_mut().context("annotation bodies")? {
        let Some(links) = body.get_mut("backlinks").and_then(V::as_array_mut) else {
            continue;
        };
        ids.push(id);
        for link in links.drain(..) {
            if link
                .get("semanticGeneration")
                .is_none_or(|v| v == generation)
                && link["refId"].as_str().is_some_and(|s| !s.trim().is_empty())
                && link["chapterKey"].is_string()
                && link["chapterIndex"].is_u64()
                && link["paragraphIndex"].is_u64()
            {
                saved.push(json!([id, link]));
            }
        }
    }
    if ids.is_empty() {
        return Ok(());
    }
    // A published forward edge supersedes a cached backlink of the same id,
    // even when the forward edge is stale. Never match by marker text.
    let mut query = db.prepare_cached(
        "WITH edges AS (
           SELECT l.definition_id,l.link_id,l.spine_id,l.chapter_index,l.paragraph_index,
                  l.ordinal,l.source_kind,l.label,l.start_utf16,l.end_utf16,l.image_occurrence
           FROM json_each(?1) ids CROSS JOIN epub_links l
           WHERE l.book_id=?2 AND l.generation=?3 AND l.definition_id=ids.value AND l.channel='annotation'
           UNION ALL
           SELECT j.value->>'$[0]',j.value->>'$[1].refId',s.id,s.ordinal,j.value->>'$[1].paragraphIndex',
                  j.key,j.value->>'$[1].anchor.type',j.value->>'$[1].anchor.label',
                  coalesce(j.value->>'$[1].anchor.startUtf16',j.value->>'$[1].anchor.offsetUtf16'),
                  j.value->>'$[1].anchor.endUtf16',j.value->>'$[1].anchor.occurrence'
           FROM json_each(?4) j JOIN spine_items s ON s.book_id=?2
              AND s.ordinal=j.value->>'$[1].chapterIndex'
              AND coalesce(s.stable_chapter_key,s.href)=j.value->>'$[1].chapterKey'
           WHERE NOT EXISTS(SELECT 1 FROM epub_links l WHERE l.book_id=?2 AND l.generation=?3
                              AND l.link_id=j.value->>'$[1].refId')
         )
         SELECT l.*, coalesce(s.stable_chapter_key,s.href) AS source_key,
                x.occurrence AS slot_occurrence,x.offset_utf16 AS slot_offset
         FROM edges l
         JOIN spine_items s ON s.id=l.spine_id AND s.book_id=?2 AND s.ordinal=l.chapter_index
         LEFT JOIN spine_image_slots x ON l.source_kind IN ('image','point') AND x.spine_id=l.spine_id
            AND x.occurrence=l.image_occurrence AND x.paragraph_index=l.paragraph_index
            AND (l.start_utf16 IS NULL OR coalesce(x.offset_utf16,0)=l.start_utf16)
         ORDER BY l.chapter_index,l.paragraph_index,l.start_utf16,l.ordinal,l.link_id",
    )?;
    let mut rows = query.query(params![
        serde_json::to_string(&ids)?,
        book,
        generation,
        serde_json::to_string(&saved)?
    ])?;
    let mut seen = BTreeSet::new();
    let mut source_chapter = None;
    let mut source_lines = Vec::<String>::new();
    while let Some(row) = rows.next()? {
        let (Ok(index), Ok(p), Some(key)) = (
            row.get::<_, u64>("chapter_index"),
            row.get::<_, usize>("paragraph_index"),
            string(row, "source_key").filter(|s| !s.trim().is_empty()),
        ) else {
            continue;
        };
        let line = if chapter["index"] == index {
            let para = &chapter["paragraphs"][p];
            if para["hasHeimu"] == true {
                continue;
            }
            para["text"].as_str()
        } else {
            if source_chapter != Some(index) {
                let raw: String = db
                    .prepare_cached(
                        "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob),'[]')
                     FROM spine_items WHERE id=? AND book_id=?",
                    )?
                    .query_row(params![row.get_ref("spine_id")?.as_str()?, book], |r| {
                        r.get(0)
                    })?;
                source_lines = serde_json::from_str(&raw).unwrap_or_default();
                source_chapter = Some(index);
            }
            source_lines.get(p).map(String::as_str)
        };
        let Some(anchor) = line
            .filter(|s| !s.contains("[黑幕]"))
            .and_then(|s| anchor(row, s))
        else {
            continue;
        };
        let id = row.get_ref("definition_id")?.as_str()?;
        let ref_id = row.get_ref("link_id")?.as_str()?;
        if hidden_text(&anchor["label"]) || !seen.insert((id.to_owned(), ref_id.to_owned())) {
            continue;
        }
        bodies[id]["backlinks"]
            .as_array_mut()
            .context("backlinks")?
            .push(json!({
                "refId":ref_id, "chapterKey":key,"chapterIndex":index,
                "paragraphIndex":p,"semanticGeneration":generation,"anchor":anchor
            }));
    }
    Ok(())
}

// The link owns the source and may have a more specific preview than a
// shared definition. Older snapshots store the choices only on the latter.
fn complete_preview(reference: &mut V, body: Option<&V>, concealed: bool) {
    if let Some(body) = body {
        for field in [
            "target",
            "candidates",
            "printedPageLabel",
            "previewKind",
            "missingReason",
        ] {
            if reference.get(field).is_none()
                && let Some(value) = body.get(field)
            {
                reference[field] = value.clone();
            }
        }
        if reference.get("candidates").is_some() {
            reference["previewKind"] = json!("candidates");
        } else if reference.get("missingReason").is_some() {
            reference["previewKind"] = json!("unavailable");
        }
        if body["hasHeimu"] == false && reference.get("hasHeimu").is_none() {
            reference["hasHeimu"] = json!(false);
        }
    } else if reference.get("missingReason").is_none()
        && reference["target"]["type"] != "image"
        && reference.get("candidates").is_none()
    {
        mark_missing(reference, "definition_missing");
    }
    reference["completeness"] = if reference.get("missingReason").is_some() {
        json!(if reference.get("candidates").is_some()
            || body.is_some_and(|d| d["completeness"] == "partial")
        {
            "partial"
        } else {
            "missing"
        })
    } else {
        body.map_or_else(|| json!("complete"), |d| d["completeness"].clone())
    };
    if concealed || reference["hasHeimu"] == true || body.is_some_and(|d| d["hasHeimu"] == true) {
        redact(reference);
    }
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
    let (current, version): (u64, i64) = db.query_row(
        "SELECT semantic_generation,semantic_version FROM local_books WHERE id=?",
        [book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut links = db.prepare_cached(
        "SELECT l.*, x.occurrence AS slot_occurrence, x.offset_utf16 AS slot_offset,
                EXISTS(SELECT 1 FROM spine_items t WHERE t.book_id=l.book_id
                       AND t.ordinal=l.target_chapter) AS valid_chapter
         FROM epub_links l JOIN spine_items s ON s.id=l.spine_id
            AND s.book_id=l.book_id AND s.ordinal=l.chapter_index
         LEFT JOIN spine_image_slots x ON l.source_kind IN ('image','point') AND x.spine_id=l.spine_id
            AND x.occurrence=l.image_occurrence AND x.paragraph_index=l.paragraph_index
            AND (l.start_utf16 IS NULL OR coalesce(x.offset_utf16,0)=l.start_utf16)
         WHERE l.book_id=? AND l.generation=? AND l.chapter_index=?
         ORDER BY l.paragraph_index,l.ordinal",
    )?;
    let has_ranges = version >= 4
        && db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='epub_definition_ranges')",
            [],
            |row| row.get::<_, bool>(0),
        )?;
    let mut body = db.prepare_cached(if has_ranges {
        DEFINITION_SQL
    } else {
        LEGACY_DEFINITION_SQL
    })?;
    let mut nodes = owners::NodeOwners::default();
    // The definition primary key is (book, generation, id). Collect only the
    // owners' ids once, even for the legacy caller requesting all chapters.
    let mut owners = HashMap::<u64, Vec<String>>::new();
    if generation == current && generation != 0 && !chapters.is_empty() {
        let keys: HashMap<_, _> = chapters
            .iter()
            .filter_map(|ch| {
                Some((
                    ch["index"].as_u64()?,
                    ch["key"].as_str().filter(|s| !s.trim().is_empty())?,
                ))
            })
            .collect();
        // A range can be in a chapter with neither a jump target nor a link.
        // UNION interns the id when the target and one or more spans coincide.
        let mut owned = db.prepare_cached(if has_ranges {
            "SELECT target_chapter,target_chapter_key,definition_id FROM epub_definitions
             WHERE book_id=?1 AND generation=?2 AND target_chapter BETWEEN ?3 AND ?4
               AND kind IN ('endnote','footnote','annotation')
             UNION
             SELECT r.chapter_index,r.chapter_key,r.definition_id FROM epub_definition_ranges r
             JOIN epub_definitions d ON d.book_id=r.book_id AND d.generation=r.generation
               AND d.definition_id=r.definition_id AND d.kind IN ('endnote','footnote','annotation')
             WHERE r.book_id=?1 AND r.generation=?2 AND r.chapter_index BETWEEN ?3 AND ?4"
        } else {
            "SELECT target_chapter,target_chapter_key,definition_id FROM epub_definitions
             WHERE book_id=? AND generation=? AND target_chapter BETWEEN ? AND ?
               AND kind IN ('endnote','footnote','annotation')
             ORDER BY target_chapter,target_paragraph,target_offset_utf16,definition_id"
        })?;
        let mut rows = owned.query(params![
            book,
            generation,
            keys.keys().min(),
            keys.keys().max()
        ])?;
        while let Some(row) = rows.next()? {
            let index: u64 = row.get(0)?;
            if let Some(&key) = keys.get(&index)
                && row.get_ref(1)?.as_str().ok() == Some(key)
            {
                owners.entry(index).or_default().push(row.get(2)?);
            }
        }
    }
    let mut entries = index_query(db)?;
    for ch in chapters {
        let index = ch["index"].as_u64().context("chapter index")?;
        // Generation is a publication counter, independent of schema versions.
        let active = generation != 0
            && generation == current
            && (1..=ps_importer::EPUB_SEMANTIC_VERSION).contains(&version)
            && compatible(&ch["contentVersion"], ps_importer::EPUB_CONTENT_VERSION)
            && compatible(
                &ch["classifierVersion"],
                ps_importer::EPUB_CLASSIFIER_VERSION,
            )
            && (ch["semanticVersion"].is_null() || ch["semanticVersion"] == version)
            && (ch["semanticGeneration"].is_null() || ch["semanticGeneration"] == generation);
        ch["semanticGeneration"] = json!(current);
        ch["indexEntries"] = json!([]);
        ch["annotationBodies"] = json!({});
        for para in ch["paragraphs"].as_array_mut().context("paragraphs")? {
            if active {
                normalize_icons(para);
            }
            para["inlineRefs"] = json!([]);
        }
        if !active {
            continue;
        }
        let mut bodies = json!({});
        // The chapter containing the definition can have no outgoing links at all.
        // Both paths intern by the published id in this book and generation.
        if let Some(ids) = owners.remove(&index) {
            for id in ids {
                let mut definitions = body.query(params![book, generation, id])?;
                let Some(row) = definitions.next()? else {
                    continue;
                };
                let mut dto = definition(row, &id)?;
                nodes.attach(db, book, &mut dto)?;
                if dto.get("candidates").is_none() && dto.get("printedPageLabel").is_none() {
                    bodies[&id] = dto;
                }
            }
        }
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
            let destination = target(row).or_else(|| auxiliary(row)).unwrap_or(V::Null);
            let kind: String = row.get("kind")?;
            let channel = channel(row, &kind, &destination);
            if (channel == "navigation" && !row.get::<_, bool>("valid_chapter")?)
                || (destination.is_null()
                    && definition_id(row).is_none()
                    && string(row, "channel").as_deref() == Some("navigation"))
            {
                continue;
            }
            let link_id: String = row.get("link_id")?;
            // Legacy rows used navigation names even on in-place previews.
            let wire_kind = match (channel, kind.as_str()) {
                ("navigation", "chapter" | "chapter_link" | "title" | "title_link") => {
                    "chapter_nav"
                }
                ("annotation", "index_reference") => "index",
                ("annotation", "page_reference") => "cross_reference",
                ("annotation", k) if !annotation_kind(k) => "reference",
                (_, k) => k,
            };
            let mut reference = json!({
                "id":link_id, "generation":generation,
                "channel":channel, "kind":wire_kind, "anchor":anchor
            });
            if !destination.is_null() {
                reference["target"] = destination;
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
            if channel == "annotation" {
                preview(row, &mut reference);
                if navigation_kind(&kind) && reference.get("originalKind").is_none() {
                    reference["originalKind"] = json!(kind);
                }
                let id = definition_id(row);
                if let Some(id) = &id {
                    reference["definitionId"] = json!(id);
                    if bodies.get(id).is_none() {
                        let mut definitions = body.query(params![book, generation, id])?;
                        if let Some(def) = definitions.next()? {
                            let mut dto = definition(def, id)?;
                            nodes.attach(db, book, &mut dto)?;
                            // Printed locators own their definitions. Do not
                            // mask a shared footnote for one covered source.
                            if wire_kind == "index" && para["hasHeimu"] == true {
                                redact(&mut dto);
                            }
                            bodies[id] = dto;
                        }
                    }
                } else {
                    // Keep separate controls for unresolved links without
                    // inventing a body or consulting another chapter.
                    reference["definitionId"] = json!(format!("unresolved:{link_id}"));
                }
                complete_preview(
                    &mut reference,
                    id.as_ref().and_then(|id| bodies.get(id)),
                    para["hasHeimu"] == true,
                );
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
        attach_backlinks(db, book, generation, ch, &mut bodies)?;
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
            "CREATE TABLE local_books(id TEXT PRIMARY KEY,semantic_generation INTEGER,semantic_version INTEGER);
             INSERT INTO local_books VALUES('b',7,2);
             CREATE TABLE spine_items(id TEXT PRIMARY KEY,book_id TEXT,ordinal INTEGER,stable_chapter_key TEXT,href TEXT);
             INSERT INTO spine_items VALUES('s','b',0,NULL,'s'),('other','b',1,NULL,'other');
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

    fn note_database() -> Result<Connection> {
        let db = database()?;
        db.execute_batch(include_str!("../../crates/ps_db/src/v6.sql"))?;
        db.execute_batch(
            "UPDATE local_books SET semantic_version=4;
             INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,
                body_text,target_chapter_key,target_chapter,target_paragraph,target_offset_utf16)
             VALUES('b',7,'n','s','endnote','note','s',0,0,2);",
        )?;
        Ok(db)
    }

    fn note_window(db: &Connection, index: u64, key: &str) -> Result<V> {
        let mut chapters = [json!({"index":index,"key":key,"paragraphs":[{"text":"🌸Anote"}]})];
        attach_generation(db, "b", 7, &mut chapters)?;
        Ok(chapters[0]["annotationBodies"]["n"].take())
    }

    #[test]
    fn legacy_definition_point_never_authorizes_hiding() -> Result<()> {
        let db = note_database()?;
        db.execute_batch(
            "UPDATE local_books SET semantic_version=3;
             INSERT INTO epub_definition_ranges VALUES
               ('b',7,'n',0,'s',0,0,3,0,7,'explicit_container',1);",
        )?;
        let note = note_window(&db, 0, "s")?;
        assert_eq!(note["target"]["startUtf16"], 2);
        assert_eq!(note["body"], "note");
        assert_eq!(note["resolution"], "unavailable");
        assert_eq!(note["definitionRangeVerified"], false);
        assert!(note.get("definitionRanges").is_none());
        db.execute("UPDATE epub_definitions SET truncated=1", [])?;
        let clipped = note_window(&db, 0, "s")?;
        assert!(clipped.get("definitionLocation").is_none());
        assert_eq!(clipped["definitionRangeVerified"], false);

        db.execute_batch(
            "UPDATE local_books SET semantic_version=4;
             DELETE FROM epub_definition_ranges;
             ALTER TABLE epub_definitions ADD COLUMN target_end_paragraph INTEGER;
             ALTER TABLE epub_definitions ADD COLUMN target_end_utf16 INTEGER;
             UPDATE epub_definitions SET truncated=0,target_end_paragraph=0,target_end_utf16=2;",
        )?;
        let empty = note_window(&db, 0, "s")?;
        assert!(empty.get("definitionLocation").is_none());
        assert_eq!(empty["definitionRangeVerified"], false);
        assert!(empty.get("definitionRanges").is_none());
        Ok(())
    }

    #[test]
    fn positive_preview_location_cannot_override_the_published_hide_flag() -> Result<()> {
        let db = note_database()?;
        db.execute_batch(
            r#"ALTER TABLE epub_definitions ADD COLUMN definition_location_json TEXT;
               UPDATE epub_definitions SET definition_location_json='{"chapterKey":"s",
                 "chapterIndex":0,"startParagraphIndex":0,"startUtf16":3,
                 "endParagraphIndex":0,"endUtf16":7,"hideEligible":true}';"#,
        )?;
        let preview = note_window(&db, 0, "s")?;
        assert_eq!(preview["definitionLocation"]["startUtf16"], 3);
        assert!(preview["definitionLocation"].get("hideEligible").is_none());
        assert_eq!(preview["definitionRangeVerified"], false);
        db.execute(
            "INSERT INTO epub_definition_ranges VALUES
               ('b',7,'n',0,'s',0,0,3,0,7,'bounded_marker',0)",
            [],
        )?;
        let note = note_window(&db, 0, "s")?;
        assert_eq!(note["definitionRanges"][0]["hideEligible"], false);
        assert_eq!(note["definitionRangeVerified"], false);
        Ok(())
    }

    #[test]
    fn published_range_owns_its_chapter_independently_of_the_jump() -> Result<()> {
        let db = note_database()?;
        db.execute_batch(
            "ALTER TABLE epub_definitions ADD COLUMN owner_node_id TEXT;
             ALTER TABLE epub_definitions ADD COLUMN trusted_marker TEXT;
             UPDATE epub_definitions SET owner_node_id='node',trusted_marker='①';
             INSERT INTO local_books VALUES('x',7,4);
             INSERT INTO epub_definition_ranges VALUES
               ('b',7,'n',0,'other',1,0,3,0,7,'reciprocal_anchor',1),
               ('b',6,'n',0,'other',1,0,1,0,2,'explicit_container',1),
               ('x',7,'n',0,'other',1,0,0,0,1,'bounded_marker',1),
               ('b',7,'n',1,'wrong',1,0,0,0,1,'explicit_container',1);",
        )?;
        let note = note_window(&db, 1, "other")?;
        assert_eq!(note["semanticVersion"], 4);
        assert_eq!(note["semanticGeneration"], 7);
        assert_eq!(note["resolution"], "confirmed");
        assert_eq!(note["definitionRangeVerified"], true);
        assert_eq!(note["ownerChapterKey"], "other");
        assert_eq!(note["ownerNodeId"], "node");
        assert_eq!(note["trustedMarker"], "①");
        assert_eq!(note["target"]["chapterKey"], "s");
        assert_eq!(note["target"]["startUtf16"], 2);
        assert_eq!(note["definitionLocation"]["startUtf16"], 3);
        assert_eq!(note["definitionLocation"]["chapterKey"], "other");
        assert_eq!(
            note["definitionRanges"],
            json!([{"chapterKey":"other","chapterIndex":1,
                "startParagraphIndex":0,"startUtf16":3,"endParagraphIndex":0,"endUtf16":7,
                "evidence":"reciprocal_anchor","hideEligible":true}])
        );
        assert_eq!(note_window(&db, 0, "s")?, note);
        db.execute("UPDATE local_books SET semantic_generation=8", [])?;
        assert!(note_window(&db, 1, "other")?.is_null());
        Ok(())
    }

    #[test]
    fn disjoint_spans_keep_ordinal_order_and_respect_ambiguity() -> Result<()> {
        let db = note_database()?;
        db.execute_batch(
            "ALTER TABLE epub_definitions ADD COLUMN resolution TEXT;
             INSERT INTO epub_definition_ranges VALUES
               ('b',7,'n',1,'s',0,0,2,0,3,'bounded_marker',0),
               ('b',7,'n',0,'s',0,0,4,1,0,'explicit_container',1);",
        )?;
        let note = note_window(&db, 0, "s")?;
        assert!(note.get("definitionLocation").is_none());
        assert_eq!(
            note["definitionRanges"][0]["evidence"],
            "explicit_container"
        );
        assert_eq!(note["definitionRanges"][0]["hideEligible"], true);
        assert_eq!(note["definitionRanges"][1]["evidence"], "bounded_marker");
        assert_eq!(note["definitionRanges"][1]["hideEligible"], false);
        db.execute("UPDATE epub_definitions SET resolution='ambiguous'", [])?;
        let ambiguous = note_window(&db, 0, "s")?;
        assert_eq!(ambiguous["resolution"], "ambiguous");
        assert_eq!(ambiguous["definitionRangeVerified"], false);
        assert_eq!(ambiguous["definitionRanges"][0]["hideEligible"], false);
        Ok(())
    }

    #[test]
    fn candidate_preview_cannot_grant_hiding() -> Result<()> {
        let item = json!({
            "type":"text","chapterKey":"s","chapterIndex":0,"paragraphIndex":0,"startUtf16":2,
            "resolution":"ambiguous","definitionRangeVerified":true,
            "ranges":[
                {"chapterKey":"s","chapterIndex":0,"startParagraphIndex":0,"startUtf16":3,
                 "endParagraphIndex":0,"endUtf16":7,"evidence":"bounded_marker","hideEligible":true},
                {"chapterKey":"s","chapterIndex":0,"startParagraphIndex":0,"startUtf16":2,
                 "endParagraphIndex":0,"endUtf16":2,"evidence":"bounded_marker","hideEligible":true}
            ]
        });
        let projected = candidate(item, "n", 0, None).context("candidate preview")?;
        assert_eq!(projected["resolution"], "ambiguous");
        assert_eq!(projected["definitionRangeVerified"], false);
        assert_eq!(projected["definitionRanges"][0]["hideEligible"], false);
        assert!(projected["definitionRanges"].get(1).is_none());
        Ok(())
    }

    #[test]
    fn navigation_whitelist_includes_cover_images_but_not_notes() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "ALTER TABLE epub_links ADD COLUMN target_occurrence INTEGER;
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,source_kind,start_utf16,end_utf16,label,target_document_key,
                target_chapter_key,target_chapter,target_paragraph,target_occurrence)
             VALUES
               ('b',7,'a','s',0,0,0,'annotation','toc','text',2,3,'A','other','other',1,0,NULL),
               ('b',7,'b','s',0,0,1,'annotation','chapter_nav','text',2,3,'A','other','other',1,NULL,NULL),
               ('b',7,'c','s',0,0,2,'annotation','nav','text',2,3,'A','other','other',1,NULL,0);",
        )?;
        let page = chapter(&db, 7)?;
        let refs = &page["paragraphs"][0]["inlineRefs"];
        for (i, kind) in ["text", "chapter", "image"].iter().enumerate() {
            assert_eq!(refs[i]["channel"], "navigation");
            assert_eq!(refs[i]["target"]["type"], *kind);
            assert!(refs[i].get("definitionId").is_none());
        }
        assert_eq!(refs[2]["target"]["occurrence"], 0);
        db.query_row(
            "SELECT 'navigation' AS channel, '' AS definition_id",
            [],
            |row| {
                let image = json!({"type":"image"});
                assert_eq!(channel(row, "toc", &image), "navigation");
                assert_eq!(
                    channel(row, "nav", &json!({"type":"auxiliary"})),
                    "annotation"
                );
                for kind in ["footnote", "endnote", "index", "index_reference"] {
                    assert_eq!(channel(row, kind, &image), "annotation");
                }
                Ok(())
            },
        )?;
        db.query_row("SELECT 'n' AS definition_id", [], |row| {
            assert_eq!(channel(row, "toc", &json!({"type":"text"})), "annotation");
            Ok(())
        })?;
        Ok(())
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
        assert_eq!(r["kind"], "index");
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
    fn marker_alias_keeps_real_slot_and_point_destinations_separate() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "UPDATE local_books SET semantic_version=3;
             INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,fragment,kind,body_text)
                VALUES('b',7,'d','notes','n','footnote','Note');
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,definition_id,source_kind,start_utf16,image_occurrence,label,
                target_document_key,target_fragment) VALUES
                ('b',7,'a','s',0,0,0,'annotation','footnote','d','image',NULL,9,'*','notes','n'),
                ('b',7,'b','s',0,0,1,'annotation','footnote','d','point',2,9,'*','notes','n');"
        )?;
        let mut chapters = [json!({"index":0,"contentVersion":5,"paragraphs":[{
            "text":"🌸A","inlineImages":[
                {"kind":"note-icon","semantic":"note-marker","classifierVersion":2,"occurrence":9,"offsetUtf16":2},
                {"kind":"note-marker","imageSemantic":"note-marker","occurrence":13},
                {"kind":"glyph","semantic":"note-marker","occurrence":14}
            ]
        }]})];
        attach_generation(&db, "b", 7, &mut chapters)?;
        let p = &chapters[0]["paragraphs"][0];
        assert_eq!(p["inlineImages"][0]["semantic"], "note-marker");
        assert_eq!(p["inlineImages"][1]["kind"], "note-icon");
        assert_eq!(p["inlineImages"][1]["imageSemantic"], "note-marker");
        assert_eq!(p["inlineImages"][2]["kind"], "glyph");
        assert_eq!(
            p["inlineRefs"][0]["anchor"],
            json!({
                "type":"image","label":"*","offsetUtf16":2,"occurrence":9
            })
        );
        assert_eq!(
            p["inlineRefs"][1]["anchor"],
            json!({
                "type":"point","label":"*","offsetUtf16":2,"occurrence":9
            })
        );
        assert_eq!(p["inlineRefs"][1]["target"]["type"], "auxiliary");
        Ok(())
    }

    #[test]
    fn missing_definition_or_preview_keeps_the_marker_and_proven_target() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "PRAGMA foreign_keys=OFF;
             ALTER TABLE epub_links ADD COLUMN preview_kind TEXT;
             ALTER TABLE epub_definitions ADD COLUMN preview_kind TEXT;
             INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,fragment,kind,body_text,preview_kind)
                VALUES('b',7,'d','notes','n','footnote','原注','unavailable');
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,definition_id,source_kind,start_utf16,end_utf16,label,
                target_document_key,target_fragment,target_chapter_key,target_chapter,preview_kind) VALUES
                ('b',7,'a','s',0,0,0,'annotation','footnote','gone','text',2,3,'A','two','n','two',1,NULL),
                ('b',7,'b','s',0,0,1,'annotation','footnote','d','point',3,NULL,'*','notes','n',NULL,NULL,'unavailable'),
                ('b',7,'c','s',0,0,2,'annotation','footnote',NULL,'point',3,NULL,'*','',NULL,NULL,NULL,'missing');"
        )?;
        let ch = chapter(&db, 7)?;
        let refs = &ch["paragraphs"][0]["inlineRefs"];
        assert_eq!(refs.as_array().unwrap().len(), 3);
        assert_eq!(refs[0]["previewKind"], "unavailable");
        assert_eq!(refs[0]["missingReason"], "definition_missing");
        assert_eq!(refs[0]["completeness"], "missing");
        assert_eq!(refs[0]["target"]["chapterIndex"], 1);
        assert_eq!(refs[0]["definitionId"], "gone");
        assert!(ch["annotationBodies"].get("gone").is_none());
        assert_eq!(refs[1]["missingReason"], "target_missing");
        assert_eq!(refs[1]["completeness"], "partial");
        assert_eq!(refs[1]["target"]["fragment"], "n");
        assert_eq!(ch["annotationBodies"]["d"]["target"]["fragment"], "n");
        assert_eq!(ch["annotationBodies"]["d"]["body"], "原注");
        assert_eq!(refs[2]["previewKind"], "unavailable");
        assert_eq!(refs[2]["definitionId"], "unresolved:c");
        assert!(refs[2].get("target").is_none());
        Ok(())
    }

    #[test]
    fn version_and_grapheme_checks_are_independent_of_generation() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "UPDATE local_books SET semantic_version=3;
             INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,source_kind,start_utf16,label,target_document_key) VALUES
                ('b',7,'inside','s',0,0,0,'annotation','footnote','point',1,'*','notes'),
                ('b',7,'end','s',0,0,1,'annotation','footnote','point',2,'*','notes');"
        )?;
        let current = json!({"index":0,"contentVersion":5,"semanticVersion":3,"classifierVersion":2,
            "semanticGeneration":7,"paragraphs":[{"text":"e\u{301}"}]});
        let mut chapters = [current.clone()];
        attach_generation(&db, "b", 7, &mut chapters)?;
        let refs = chapters[0]["paragraphs"][0]["inlineRefs"]
            .as_array()
            .unwrap();
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0]["id"], "end");
        for (name, n) in [
            ("semanticVersion", 4),
            ("contentVersion", 6),
            (
                "classifierVersion",
                ps_importer::EPUB_CLASSIFIER_VERSION + 1,
            ),
            ("semanticGeneration", 6),
        ] {
            chapters[0] = current.clone();
            chapters[0][name] = json!(n);
            attach_generation(&db, "b", 7, &mut chapters)?;
            assert_eq!(
                chapters[0]["paragraphs"][0]["inlineRefs"],
                json!([]),
                "{name}"
            );
        }
        Ok(())
    }

    #[test]
    fn mixed_choices_preserve_missing_fragments_and_mask_all_text() -> Result<()> {
        let db = database()?;
        let mut items = json!([
            {"type":"unavailable","status":"missing","documentKey":"notes","fragment":"lost"},
            {"type":"auxiliary","documentKey":"notes","fragment":"ok","body":"原文",
             "chapterTitle":"章题","source":"出处","truncated":true}
        ]);
        for hidden in [false, true] {
            items[1]["hasHeimu"] = json!(hidden);
            let mut dto = json!({"id":"d"});
            db.query_row("SELECT ? AS candidates_json", [items.to_string()], |row| {
                preview(row, &mut dto);
                Ok(())
            })?;
            let choices = &dto["candidates"];
            assert_eq!(dto["previewKind"], "candidates");
            assert_eq!(choices[0]["target"]["fragment"], "lost");
            assert_eq!(choices[0]["previewKind"], "unavailable");
            assert_eq!(choices[0]["completeness"], "missing");
            assert_eq!(choices[1]["completeness"], "truncated");
            for text in ["原文", "章题", "出处"] {
                assert_eq!(dto.to_string().contains(text), !hidden);
            }
        }
        Ok(())
    }

    #[test]
    fn definition_candidates_survive_duplicate_ids_and_cross_chapter_targets() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            r#"ALTER TABLE epub_definitions ADD COLUMN candidates_json TEXT;
               INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text,candidates_json)
                 VALUES('b',7,'d','notes','endnote','', '[
                   {"id":"fn1","type":"text","chapterKey":"a","chapterIndex":0,"paragraphIndex":1,
                    "startUtf16":0,"endUtf16":2,"excerpt":"甲","chapterTitle":"第一章"},
                   {"id":"fn1","target":{"type":"text","chapterKey":"b","chapterIndex":1,
                    "paragraphIndex":2,"startUtf16":4,"extra":true},"body":"乙","source":"第二章"},
                   {"id":"fn1","type":"text","chapterKey":"b","chapterIndex":1,
                    "paragraphIndex":3,"startUtf16":0,"excerpt":"丙"},
                   {"type":"text","chapterIndex":1,"paragraphIndex":0,"startUtf16":0}
                 ]');
               INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                 ordinal,channel,kind,definition_id,source_kind,start_utf16,end_utf16,label,target_document_key)
                 VALUES('b',7,'link','s',0,0,0,'annotation','endnote','d','text',2,3,'A','notes');"#
        )?;
        let ch = chapter(&db, 7)?;
        let r = &ch["paragraphs"][0]["inlineRefs"][0];
        assert_eq!(r["previewKind"], "candidates");
        let items = r["candidates"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_ne!(items[0]["id"], items[1]["id"]);
        assert_eq!(items[0]["chapterTitle"], "第一章");
        assert_eq!(items[0]["target"]["endUtf16"], 2);
        assert_eq!(items[1]["target"]["chapterIndex"], 1);
        assert!(items[1]["target"].get("extra").is_none());
        assert_eq!(items[1]["body"], "乙");
        assert_eq!(items[1]["source"], "第二章");
        assert_eq!(items[2]["target"]["paragraphIndex"], 3);
        assert_eq!(ch["annotationBodies"]["d"]["candidates"], r["candidates"]);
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
fn published_endnote_is_visible_in_its_own_window_without_outgoing_links() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut client = test_client(root.path())?;
    let path = root.path().join("endnote.epub");
    write_window_book(
        &path,
        "<html><body><p>𠮷<a role='doc-noteref' href='b.xhtml#fn1'>①</a>\
            乙<a role='doc-noteref' href='b.xhtml#fn1'>①</a></p></body></html>",
        "<html><body><h2>注释</h2><p role='doc-endnote' id='fn1'>独立的原注</p></body></html>",
    )?;
    let book = ps_importer::import(&mut client.personal, &path, ps_importer::Mode::Link)?;
    // Open the owner first. No source chapter or navigation history is resident.
    let window = client.load_window(&book, &json!({"mode":"chapter","chapterIndex":1}))?;
    let owner = &window["chapters"][0];
    let notes = owner["annotationBodies"]
        .as_object()
        .context("owner notes")?;
    assert_eq!(notes.len(), 1);
    let (id, note) = notes.iter().next().unwrap();
    assert_eq!(note["body"], "独立的原注");
    assert_eq!(note["definitionLocation"]["chapterKey"], owner["key"]);
    assert_eq!(note["definitionLocation"]["chapterIndex"], 1);
    assert_eq!(note["definitionLocation"]["startParagraphIndex"], 1);
    assert_eq!(note["backlinks"][0]["anchor"]["startUtf16"], 2);
    assert_eq!(note["backlinks"][1]["anchor"]["startUtf16"], 4);
    let source = client.load_window(&book, &json!({"mode":"chapter","chapterIndex":0}))?;
    assert_eq!(&source["chapters"][0]["annotationBodies"][id], note);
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
    // A current book skips automatic upgrades. Force a real new publication
    // and verify its counter independently of the three schema versions.
    let initial: u64 = client.personal.db.query_row(
        "SELECT semantic_generation FROM local_books WHERE id=?",
        [&book],
        |r| r.get(0),
    )?;
    ps_importer::EpubUpgrade::reparse(&client.personal, &book, &mut File::open(&path)?, |_| {})?;
    let result = client.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
    let chapter = &result["chapters"][0];
    assert_eq!(chapter["contentVersion"], ps_importer::EPUB_CONTENT_VERSION);
    assert_eq!(chapter["semanticGeneration"], initial + 1);
    let refs = &chapter["paragraphs"][0]["inlineRefs"];
    assert_eq!(refs[0]["channel"], "annotation");
    assert_eq!(refs[0]["definitionId"], refs[1]["definitionId"]);
    assert_eq!(refs[2]["target"]["type"], "chapter");
    assert_eq!(refs[2]["channel"], "navigation");
    assert_eq!(chapter["annotationBodies"].as_object().unwrap().len(), 1);
    let publisher = &chapter["publisher"];

    let groups = publisher["layout"]["groups"].as_array().with_context(|| {
        format!(
            "missing published groups for content version {} (status {})",
            chapter["contentVersion"], chapter["publisherStatus"]
        )
    })?;
    let styles = &publisher["manifest"]["styles"];
    let paragraphs = &publisher["layout"]["paragraphs"];
    let quote = groups
        .iter()
        .find(|g| g["kind"] == "quote")
        .context("blockquote group")?;
    assert_eq!(quote["parentId"], groups[0]["id"]);
    assert_eq!(quote["start"], 0);
    assert_eq!(quote["endExclusive"], 2);
    let g = &styles[quote["styleId"].as_str().context("quote style")?];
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
    let list = groups
        .iter()
        .find(|g| g["ordered"] == true)
        .context("ordered list group")?;
    assert_eq!(
        styles[list["styleId"].as_str().context("list style")?]["listStyleType"],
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
    assert_eq!(result["toc"][1]["title"], "未命名章节 2");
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
