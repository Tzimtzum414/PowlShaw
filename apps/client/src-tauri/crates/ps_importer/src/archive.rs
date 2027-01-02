mod catalog;
mod chapter;
pub(super) mod text;
use super::*;
use roxmltree::{Document, Node};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use zip::ZipArchive;

pub(super) const MAX_ENTRIES: usize = 20_000;

pub(super) fn strip_prefix(mut name: &str) -> &str {
    while let Some(rest) = name.strip_prefix("./").or_else(|| name.strip_prefix(".\\")) {
        name = rest;
    }
    name
}

fn safe(s: &str) -> bool {
    let s = strip_prefix(s);
    relative(s) && !s.split(['/', '\\']).any(|p| matches!(p, ".." | "."))
}

fn relative(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with(['/', '\\'])
        && !s.contains('\0')
        && !matches!(s.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
}

fn visible(name: &str) -> bool {
    !strip_prefix(name)
        .split(['/', '\\'])
        .any(|part| part.starts_with('.') || part.eq_ignore_ascii_case("__MACOSX"))
}

pub(super) fn raster(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "png" | "jpeg" | "jpg" | "gif" | "webp"
        )
    })
}

pub(super) fn root_opf(name: &str) -> bool {
    let name = strip_prefix(name);
    visible(name)
        && !name.contains(['/', '\\'])
        && name
            .rsplit_once('.')
            .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("opf"))
}

// Look up normalized references but retain the ZIP's actual key for by_name,
// chapter bindings and later image requests. Never guess on a case collision.
pub(super) struct Entries<'a> {
    exact: HashMap<String, &'a str>,
    folded: HashMap<String, Option<&'a str>>,
}
impl<'a> Entries<'a> {
    fn new(names: impl Iterator<Item = &'a str>) -> Result<Self> {
        let mut exact = HashMap::new();
        let mut folded = HashMap::new();
        for name in names {
            let path = strip_prefix(name).replace('\\', "/");
            folded
                .entry(path.to_lowercase())
                .and_modify(|v| *v = None)
                .or_insert(Some(name));
            ensure!(exact.insert(path, name).is_none(), "duplicate zip path");
        }
        Ok(Self { exact, folded })
    }

    pub(super) fn resolve(&self, base: &str, src: &str) -> Option<&'a str> {
        let raw = src.trim().split(['#', '?']).next()?;
        let decoded = percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .ok()?;
        // Literal ../ references between EPUB directories are valid. Decoding
        // may not introduce a new parent component.
        let parents = |s: &str| s.split(['/', '\\']).filter(|p| *p == "..").count();
        if decoded != raw && parents(&decoded) > parents(raw) {
            return None;
        }
        let path = href(base, &decoded).ok()?;
        // Some packagers use the literal percent escapes in ZIP names.
        match self.lookup(&path) {
            None if decoded != raw => self.lookup(&href(base, raw).ok()?),
            key => key,
        }
    }

    fn lookup(&self, path: &str) -> Option<&'a str> {
        self.exact
            .get(path)
            .copied()
            .or_else(|| self.folded.get(&path.to_lowercase()).copied().flatten())
    }
}

pub(super) fn read(z: &mut ZipArchive<&mut File>, key: &str) -> Result<Vec<u8>> {
    ensure!(safe(key));
    let mut f = z.by_name(key)?;
    let len = f.size();
    ensure!(len <= PART);
    let mut out = Vec::new();
    f.by_ref().take(len + 1).read_to_end(&mut out)?;
    ensure!(out.len() as u64 == len);
    Ok(out)
}
fn href(opf: &str, path: &str) -> Result<String> {
    let mut pieces: Vec<_> = strip_prefix(opf).split(['/', '\\']).collect();
    pieces.pop();
    let path = strip_prefix(path);
    ensure!(relative(path) && !path.contains(":/") && !path.contains(":\\"));
    for part in path.split(['/', '\\']) {
        match part {
            ".." => {
                ensure!(pieces.pop().is_some());
            }
            "." | "" => {}
            s => pieces.push(s),
        }
    }
    let name = pieces.join("/");
    ensure!(safe(&name));
    Ok(name)
}

pub(super) fn decode_markup(bytes: &[u8]) -> Cow<'_, str> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(bytes)
        && !text.contains('\0')
    {
        return Cow::Borrowed(text);
    }
    // Bound the encoding probe even for a large chapter with an ASCII preamble.
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii() || *b == 0)
        .unwrap_or(0);
    let start = start.saturating_sub(64) & !1;
    let end = (start + 65536).min(bytes.len());
    detect_encoding(&bytes[start..end], end == bytes.len())
        .decode(bytes)
        .0
}

// A system identifier can contain '>'. Scan past quoted literals before
// treating it as the end of the declaration or allowing HTML recovery.
fn after_doctype(declaration: &str) -> Result<&str> {
    let mut quote = None;
    for (i, byte) in declaration.bytes().enumerate() {
        if let Some(delimiter) = quote {
            if byte == delimiter {
                quote = None;
            }
            continue;
        }
        match byte {
            b'\'' | b'"' => quote = Some(byte),
            b'[' => bail!("custom entities are not allowed"),
            b'>' => return Ok(&declaration[i + 1..]),
            _ => {}
        }
    }
    bail!("unterminated doctype")
}

pub(super) fn page_xml(bytes: Vec<u8>) -> Result<String> {
    let decoded = decode_markup(&bytes);
    let start = decoded.trim_start();
    let mut rest = start;
    loop {
        if let Some(comment) = rest.strip_prefix("<!--") {
            rest = comment.split_once("-->").context("unterminated comment")?.1;
        } else if let Some(pi) = rest.strip_prefix("<?") {
            rest = pi.split_once("?>").context("unterminated instruction")?.1;
        } else if rest
            .get(..9)
            .is_some_and(|s| s.eq_ignore_ascii_case("<!DOCTYPE"))
        {
            rest = after_doctype(rest)?;
        } else {
            break;
        }
        rest = rest.trim_start();
    }
    if rest.len() != start.len() {
        return text::xml(rest.as_bytes().to_vec());
    }
    match decoded {
        Cow::Borrowed(_) => text::xml(bytes),
        Cow::Owned(decoded) => text::xml(decoded.into_bytes()),
    }
}

// HTML5 recovers named entities, HTML void tags and undeclared EPUB prefixes.
// Rebuild only the body markup needed by the XML image and footnote extractors.
// Neither DTDs nor publisher scripts are copied into the recovered document.
fn recover_html(raw: &str) -> String {
    use scraper::{ElementRef, Html, Node, Selector};

    fn escape(out: &mut String, value: &str) {
        for c in value.chars() {
            match c {
                '&' => out.push_str("&amp;"),
                '<' => out.push_str("&lt;"),
                '>' => out.push_str("&gt;"),
                '"' => out.push_str("&quot;"),
                '\t' | '\n' | '\r' => out.push(c),
                '\0'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => out.push(' '),
                _ => out.push(c),
            }
        }
    }

    let page = Html::parse_document(raw);
    let body = page.root_element();
    let mut out = String::from(r#"<html xmlns:epub="http://www.idpf.org/2007/ops">"#);
    let images = Selector::parse("img, image").unwrap();
    let mut pending: Vec<_> = body.children().rev().map(|n| (n, false)).collect();
    while let Some((node, closing)) = pending.pop() {
        if let Node::Text(text) = node.value() {
            escape(&mut out, text);
            continue;
        }
        let Some(el) = ElementRef::wrap(node) else {
            continue;
        };
        let tag = el.value().name();
        if closing {
            out.push_str("</");
            out.push_str(tag);
            out.push('>');
            continue;
        }
        if matches!(
            tag,
            "script" | "template" | "iframe" | "object" | "noscript"
        ) {
            continue;
        }
        if images.matches(&el) {
            // SVG xlink attributes have a namespace and the local name "href".
            if let Some(src) = el.attr("src").or_else(|| {
                el.value()
                    .attrs()
                    .find_map(|(name, v)| matches!(name, "href" | "xlink:href").then_some(v))
            }) {
                out.push_str(if tag == "image" {
                    "<image href=\""
                } else {
                    "<img src=\""
                });
                escape(&mut out, src);
                out.push('"');
                for attr in [
                    "alt",
                    "aria-label",
                    "width",
                    "height",
                    "id",
                    "class",
                    "role",
                    "style",
                    "title",
                    "epub:type",
                    "xml:id",
                ] {
                    if let Some(v) = el.attr(attr) {
                        out.push(' ');
                        out.push_str(attr);
                        out.push_str("=\"");
                        escape(&mut out, v);
                        out.push('"');
                    }
                }
                out.push_str("/>");
            }
            continue;
        }
        // Keep SVG until its viewport and accessible name have been captured.
        if tag.starts_with(|c: char| c.is_ascii_alphabetic())
            && tag.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            out.push('<');
            out.push_str(tag);
            for attr in [
                "id",
                "class",
                "role",
                "href",
                "epub:type",
                "rel",
                "style",
                "name",
                "xml:id",
                "start",
                "value",
                "alt",
                "aria-label",
                "width",
                "height",
                "viewBox",
                "data-ps-note-icon",
                "title",
                "type",
                "content",
                "lang",
                "face",
            ] {
                let value = el
                    .attr(attr)
                    .or_else(|| (attr == "epub:type").then(|| el.attr("ops:type")).flatten());
                if let Some(value) = value {
                    out.push(' ');
                    out.push_str(attr);
                    out.push_str("=\"");
                    escape(&mut out, value);
                    out.push('"');
                }
            }
            out.push('>');
            pending.push((node, true));
        }
        pending.extend(node.children().rev().map(|child| (child, false)));
    }
    out.push_str("</html>");
    out
}

pub(super) fn parse_page<'a>(raw: &'a str, repaired: &'a mut String) -> Result<Document<'a>> {
    if let Ok(doc) = Document::parse(raw) {
        return Ok(doc);
    }
    *repaired = recover_html(raw);
    Ok(Document::parse(repaired)?)
}

fn image_source<'a>(node: Node<'a, '_>) -> Option<&'a str> {
    match node.tag_name().name() {
        "img" => node.attribute("src"),
        "image" => node
            .attribute("href")
            .or_else(|| node.attribute(("http://www.w3.org/1999/xlink", "href"))),
        _ => None,
    }
}

fn image_links<'a>(body: Node<'a, '_>) -> impl Iterator<Item = &'a str> {
    body.descendants().filter_map(image_source)
}

fn synthetic_icon(n: Node) -> bool {
    n.is_text()
        && n.text().is_some_and(|text| text.trim() == "※")
        && n.parent_element()
            .is_some_and(|p| p.has_attribute("data-ps-note-icon"))
}

fn validate_raster_header(bytes: &[u8], declared: Option<image::ImageFormat>) -> bool {
    ps_reader_host::validate_image(bytes).is_ok_and(|info| {
        declared
            .is_none_or(|expected| image::ImageFormat::from_mime_type(info.mime) == Some(expected))
    })
}

#[derive(Default)]
struct Rasters<'a> {
    declared: HashMap<&'a str, image::ImageFormat>,
    readable: HashMap<&'a str, bool>,
}

impl<'a> Rasters<'a> {
    fn from_manifest(doc: &Document, entries: &Entries<'a>, opf: &str) -> Self {
        let mut rasters = Self::default();
        for item in doc.descendants().filter(|n| {
            n.has_tag_name("item") && n.parent().is_some_and(|p| p.has_tag_name("manifest"))
        }) {
            let format = match item
                .attribute("media-type")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase()
                .as_str()
            {
                "image/jpeg" => image::ImageFormat::Jpeg,
                "image/png" => image::ImageFormat::Png,
                "image/gif" => image::ImageFormat::Gif,
                "image/webp" => image::ImageFormat::WebP,
                _ => continue,
            };
            if let Some(path) = item
                .attribute("href")
                .and_then(|src| entries.resolve(opf, src))
            {
                rasters.declared.entry(path).or_insert(format);
            }
        }
        rasters
    }

    fn candidate(&self, key: &str) -> bool {
        raster(key) || self.declared.contains_key(key)
    }

    // Cache both outcomes. Only cover selection needs the decoded pixels.
    fn readable(&mut self, z: &mut ZipArchive<&mut File>, key: &'a str) -> bool {
        if let Some(&valid) = self.readable.get(key) {
            return valid;
        }
        let valid = self.candidate(key)
            && read(z, key)
                .is_ok_and(|bytes| validate_raster_header(&bytes, self.declared.get(key).copied()));
        self.readable.insert(key, valid);
        valid
    }
}

fn find_cover<'a>(
    z: &mut ZipArchive<&mut File>,
    entries: &Entries<'a>,
    rasters: &Rasters<'a>,
    candidates: impl Iterator<Item = &'a str>,
) -> Option<image::DynamicImage> {
    let mut tried = HashSet::new();
    let mut pending = Vec::new();
    for candidate in candidates {
        pending.push((candidate, 0));
        while let Some((key, depth)) = pending.pop() {
            if !tried.insert(key) {
                continue;
            }
            let Ok(bytes) = read(z, key) else { continue };
            let mut repaired = String::new();
            if rasters.candidate(key) {
                let declared = rasters.declared.get(key).copied();
                if let Ok(img) = decode_raster_as(bytes, declared).and_then(check_cover) {
                    return Some(img);
                }
            } else if depth < 2 && image::guess_format(&bytes).is_err() {
                let Ok(raw) = page_xml(bytes) else { continue };
                let Ok(doc) = parse_page(&raw, &mut repaired) else {
                    continue;
                };
                // A guide can point to an XHTML page, itself linking an SVG.
                let start = pending.len();
                pending.extend(
                    image_links(doc.root_element())
                        .filter_map(|src| entries.resolve(key, src).map(|name| (name, depth + 1))),
                );
                pending[start..].reverse();
            }
        }
    }
    None
}
fn value(n: roxmltree::Node) -> String {
    n.descendants()
        .filter(|c| c.is_text())
        .filter_map(|c| c.text())
        .collect::<String>()
        .trim()
        .to_owned()
}

pub(super) fn text_nodes<'a, 'input>(
    body: roxmltree::Node<'a, 'input>,
) -> impl Iterator<Item = roxmltree::Node<'a, 'input>> {
    body.descendants().filter(|n| {
        n.is_text()
            && !synthetic_icon(*n)
            && !n
                .ancestors()
                .any(|a| matches!(a.tag_name().name(), "script" | "style" | "svg" | "image"))
    })
}

mod upgrade;
pub use upgrade::{upgrade_epub, upgrade_epub_prioritized};

#[derive(Default)]
struct Chapter {
    key: String,
    toc_anchors: HashMap<String, Option<(i64, i64)>>,
    title: String,
    title_meta: serde_json::Value,
    html: String,
    lines: Vec<String>,
    comic: bool,
    size: Option<(u32, u32)>,
    images: Vec<(usize, String, Option<images::Raster>)>,
    slots: Vec<(ps_reader_host::ImageSlot, images::Classification, String)>,
    presentation: Option<String>,
    notes: Vec<epub_notes::Resolved>,
}
impl Chapter {
    fn page(key: &str, title_meta: serde_json::Value) -> Self {
        Self {
            key: key.into(),
            title: title_meta["navigationTitle"]
                .as_str()
                .unwrap_or_default()
                .into(),
            title_meta,
            comic: true,
            ..Default::default()
        }
    }
    fn bind(&self, sink: &Sink, spine: &str) -> Result<()> {
        text::validate_inline_slots(
            &self.lines,
            self.slots
                .iter()
                .filter(|(_, detail, _)| detail.placement == "inline")
                .map(|(slot, detail, _)| (slot, detail.kind)),
        )?;
        let db = sink.db;
        if let Some((width, height)) = self.size {
            db.execute(
                "UPDATE spine_items SET width=?,height=? WHERE id=?",
                params![width, height, spine],
            )?;
        }
        db.execute("DELETE FROM spine_image_slots WHERE spine_id=?", [spine])?;
        db.execute("DELETE FROM spine_images WHERE spine_id=?", [spine])?;
        for (index, name, r) in &self.images {
            let r = r.as_ref();
            db.prepare_cached("INSERT INTO spine_images(spine_id,ordinal,href,width,height,mime,digest) VALUES(?,?,?,?,?,?,?)")?
              .execute(params![spine,index,name,r.map(|r|r.width),r.map(|r|r.height),r.map(|r|&r.mime),r.map(|r|&r.digest)])?;
        }
        for (slot, detail, alt) in &self.slots {
            db.prepare_cached(
                "INSERT INTO spine_image_slots(
                    spine_id,occurrence,image_ordinal,paragraph_index,offset_utf16,kind,alt,
                    semantic,placement,action,confidence,size_source,display_width_em,
                    display_height_em,vertical_align,classifier_version)
                 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16
                 WHERE EXISTS(SELECT 1 FROM spine_images WHERE spine_id=?1 AND ordinal=?3)",
            )?
            .execute(params![
                spine,
                slot.occurrence,
                slot.image,
                slot.paragraph,
                slot.offset_utf16,
                detail.kind,
                alt,
                detail.semantic,
                detail.placement,
                detail.action,
                detail.confidence,
                detail.size_source,
                detail.display_width_em,
                detail.display_height_em,
                detail.vertical_align,
                images::CLASSIFIER_VERSION,
            ])?;
        }
        Ok(())
    }
    fn metadata(&self, index: usize) -> serde_json::Value {
        if self.title_meta.is_null() {
            ps_db::title_metadata(&self.title, index, "filename")
        } else {
            self.title_meta.clone()
        }
    }
    fn save_title(&self, db: &Connection, spine: &str, index: usize) -> Result<()> {
        let meta = self.metadata(index);
        db.execute(
            "UPDATE spine_items SET title=?1,title_meta_json=?2
             WHERE id=?3 AND (title IS NOT ?1 OR title_meta_json IS NOT ?2)",
            params![meta["navigationTitle"].as_str(), meta.to_string(), spine],
        )?;
        Ok(())
    }
    fn style(&self, db: &Connection, spine: &str) -> Result<()> {
        if let Some(data) = &self.presentation {
            // Namespacing the cache key prevents a new manifest from binding
            // stale style ids, without deleting the whole book under one lock.
            db.execute(
                "INSERT OR REPLACE INTO publisher_chapters
                 SELECT id,'inline'||?3||':'||content_digest,?2 FROM spine_items WHERE id=?1",
                params![spine, data, EPUB_CONTENT_VERSION],
            )?;
        }
        Ok(())
    }
}

// Notes are resolved after segmentation. A resource ordinal alone cannot
// identify the link when the same bitmap occurs in several places.
fn bind_image_refs(db: &Connection, book: &str, generation: i64) -> Result<()> {
    db.execute(
        "UPDATE spine_image_slots SET target_ref_id=NULL
         WHERE target_ref_id IS NOT NULL AND spine_id IN
           (SELECT id FROM spine_items WHERE book_id=?)",
        [book],
    )?;
    db.execute(
        "UPDATE spine_image_slots AS x SET target_ref_id=l.link_id
         FROM (SELECT spine_id,image_occurrence,
                      coalesce(min(CASE WHEN channel='annotation' THEN link_id END),min(link_id)) AS link_id
               FROM epub_links WHERE book_id=? AND generation=? AND source_kind='image'
               GROUP BY spine_id,image_occurrence) AS l
         WHERE x.spine_id=l.spine_id AND x.occurrence=l.image_occurrence",
        params![book, generation],
    )?;
    Ok(())
}

pub(super) struct Prepared {
    meta: Meta,
    chapters: Vec<Chapter>,
    catalog: Vec<ps_db::ReaderTocNode>,
    semantic_complete: bool,
    presentation: publisher_layout::Presentation,
}
impl Prepared {
    pub(super) fn insert(self, sink: &mut Sink) -> Result<Meta> {
        for chapter in &self.chapters {
            let spine = format!("{}-{}", sink.id, sink.n);
            sink.insert_clean(
                &chapter.key,
                chapter.metadata(sink.n),
                &chapter.html,
                &chapter.lines,
                chapter.comic,
            )?;
            chapter.bind(sink, &spine)?;
            chapter.style(sink.db, &spine)?;
        }
        self.presentation.save(sink)?;
        // A fresh spine has no old mappings to protect. The resolver skips
        // unaligned sources, so publish its other chapters in the same transaction.
        // insert_versioned only certifies a complete extraction.
        self.publish_notes(sink)?;
        Ok(self.meta)
    }

    pub(super) fn refresh_notes(&self, sink: &Sink) -> Result<()> {
        // Replacement must not erase an existing generation on a partial read.
        ensure!(self.semantic_complete, "incomplete EPUB semantics");
        self.publish_notes(sink)
    }

    // A slot repair may only have restored classifier data. Reuse the active
    // definitions and their ranges if every source still addresses the same
    // occurrence. A matching link count alone cannot establish this.
    fn sources_match(&self, sink: &Sink, generation: i64) -> Result<bool> {
        let mut stmt = sink.db.prepare(
            "SELECT chapter_index,ordinal,paragraph_index,start_utf16,image_occurrence
             FROM epub_links WHERE book_id=? AND generation=? ORDER BY chapter_index,ordinal",
        )?;
        let mut rows = stmt.query(params![sink.id, generation])?;
        for (chapter, ch) in self.chapters.iter().enumerate() {
            for (ordinal, note) in ch.notes.iter().enumerate() {
                let Some(row) = rows.next()? else {
                    return Ok(false);
                };
                if row.get::<_, usize>(0)? != chapter
                    || row.get::<_, usize>(1)? != ordinal
                    || row.get::<_, usize>(2)? != note.paragraph
                    || row.get::<_, Option<usize>>(3)? != Some(note.start)
                    || row.get::<_, Option<usize>>(4)? != note.image
                {
                    return Ok(false);
                }
            }
        }
        Ok(rows.next()?.is_none())
    }

    fn refresh_after_image_repair(&self, sink: &Sink, text_changed: bool) -> Result<()> {
        let (version, generation): (i64, i64) = sink.db.query_row(
            "SELECT semantic_version,semantic_generation FROM local_books
             WHERE id=? AND status!='taken_down'",
            [sink.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        ensure!(version <= EPUB_SEMANTIC_VERSION, "newer EPUB generation");
        if text_changed
            || version != EPUB_SEMANTIC_VERSION
            || generation <= 0
            || !self.sources_match(sink, generation)?
        {
            self.refresh_notes(sink)?;
        } else {
            bind_image_refs(sink.db, sink.id, generation)?;
            self.refresh_catalog(sink)?;
        }
        Ok(())
    }

    // Catalog and titles can be repaired independently of chapter content and
    // note generations. All callers already hold the book write transaction.
    fn refresh_catalog(&self, sink: &Sink) -> Result<()> {
        let db = sink.db;
        let book = sink.id;
        ensure!(!db.is_autocommit(), "EPUB catalog needs a transaction");
        let mut stmt = db.prepare(
            "SELECT id,ordinal,href,coalesce(stable_chapter_key,href)
             FROM spine_items WHERE book_id=? ORDER BY ordinal",
        )?;
        let mut rows = stmt.query([book])?;
        for (index, chapter) in self.chapters.iter().enumerate() {
            let row = rows.next()?.context("missing EPUB spine item")?;
            ensure!(
                row.get::<_, usize>(1)? == index
                    && row.get::<_, String>(2)? == chapter.key
                    && row.get::<_, String>(3)? == chapter.key,
                "EPUB spine changed"
            );
            chapter.save_title(db, &row.get::<_, String>(0)?, index)?;
        }
        ensure!(rows.next()?.is_none(), "EPUB spine changed");
        let state: Option<(i64, bool)> = db
            .query_row(
                "SELECT catalog_version, catalog_generation>0 AND node_count=(
                     SELECT count(*) FROM reader_toc_nodes n
                     WHERE n.book_id=c.book_id AND n.generation=c.catalog_generation
                 ) FROM reader_catalog_state c WHERE book_id=?",
                [book],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        ensure!(
            !matches!(state, Some((v, _)) if v > 1),
            "newer EPUB catalog"
        );
        let current = if state == Some((1, true)) {
            ps_db::read_reader_catalog(db, book)?
        } else {
            None
        };
        if !current.is_some_and(|mut old| {
            // Ends are derived by the reader, never persisted in version one.
            for node in &mut old.nodes {
                node.end_target = None;
            }
            old.generation > 0 && old.nodes == self.catalog
        }) {
            ps_db::write_reader_catalog(db, book, &self.catalog)?;
        }
        ps_db::prune_reader_catalog(db, book)?;
        Ok(())
    }

    fn publish_notes(&self, sink: &Sink) -> Result<()> {
        ensure!(
            !sink.db.is_autocommit(),
            "EPUB publication needs a transaction"
        );
        let book = sink.id;
        let previous: i64 = sink.db.query_row(
            "SELECT semantic_generation FROM local_books WHERE id=? AND status!='taken_down'",
            [book],
            |r| r.get(0),
        )?;
        let generation = previous
            .checked_add(1)
            .context("EPUB generation overflow")?;
        let mut seen = HashMap::new();
        let count: usize = sink.db.query_row(
            "SELECT count(*) FROM spine_items WHERE book_id=?",
            [book],
            |r| r.get(0),
        )?;
        ensure!(count == self.chapters.len(), "EPUB spine changed");
        // A reset generation counter can leave detached v6 ranges behind.
        // Clear just the incoming snapshot inside the publication transaction.
        ps_db::clear_definition_ranges(sink.db, book, generation)?;
        for (chapter, ch) in self.chapters.iter().enumerate() {
            let spine: String = sink.db.query_row(
                "SELECT id FROM spine_items WHERE book_id=?1 AND ordinal=?2
                 AND href=?3 AND coalesce(stable_chapter_key,href)=?3",
                params![book, chapter, ch.key],
                |r| r.get(0),
            )?;
            for (ordinal, note) in ch.notes.iter().enumerate() {
                note.insert(sink, &spine, generation, ordinal, &mut seen)?;
            }
        }
        bind_image_refs(sink.db, book, generation)?;
        sink.db.execute(
            "DELETE FROM epub_index_entries WHERE book_id=? AND generation<>?",
            params![book, generation],
        )?;
        // v2 is readable by the existing generation-based reader and remains
        // eligible for a v3 rebuild. Never certify an incomplete extraction.
        let version = if self.semantic_complete {
            EPUB_SEMANTIC_VERSION
        } else {
            2
        };
        ensure!(
            sink.db.execute(
                "UPDATE local_books SET semantic_version=?1,semantic_generation=?2
                 WHERE id=?3 AND semantic_generation=?4 AND status!='taken_down'",
                params![version, generation, book, previous],
            )? == 1,
            "EPUB generation changed"
        );
        // Definition ranges belong to the same snapshot as the links. Remove
        // their old rows before deleting the definitions they refer to.
        sink.db.execute(
            "DELETE FROM epub_definition_ranges WHERE book_id=? AND generation<>?",
            params![book, generation],
        )?;
        sink.db.execute(
            "DELETE FROM epub_links WHERE book_id=? AND generation<>?",
            params![book, generation],
        )?;
        sink.db.execute(
            "DELETE FROM epub_definitions WHERE book_id=? AND generation<>?",
            params![book, generation],
        )?;
        sink.db
            .execute("DELETE FROM epub_notes WHERE book_id=?", [book])?;
        ensure!(
            !sink.db.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM epub_definition_ranges r
                    LEFT JOIN epub_definitions d USING(book_id,generation,definition_id)
                    LEFT JOIN spine_items s ON s.book_id=r.book_id AND s.ordinal=r.chapter_index
                       AND coalesce(s.stable_chapter_key,s.href)=r.chapter_key
                    WHERE r.book_id=?1 AND (r.generation<>?2 OR d.definition_id IS NULL OR s.id IS NULL)
                )",
                params![book, generation],
                |r| r.get::<_, bool>(0),
            )?,
            "orphan EPUB definition range"
        );
        self.refresh_catalog(sink)
    }
}

fn checked_names(z: &mut ZipArchive<&mut File>) -> Result<Vec<String>> {
    const SPARSE_ALLOWANCE: u64 = 4 * 1024 * 1024;
    ensure!(z.len() <= MAX_ENTRIES);
    let mut total = 0u64;
    let mut names = Vec::new();
    let mut compressed = 0u64;
    for i in 0..z.len() {
        let mut entry = z.by_index(i)?;
        ensure!(
            !entry.is_symlink()
                && entry.enclosed_name().is_some()
                && (safe(entry.name()) || entry.is_dir() && strip_prefix(entry.name()).is_empty()),
            "unsafe zip entry"
        );
        compressed = compressed
            .checked_add(entry.compressed_size())
            .context("archive length")?;
        total = total.checked_add(entry.size()).context("archive length")?;
        let ratio_limit = entry.compressed_size().saturating_mul(250);
        ensure!(
            total <= MAX
                && entry.size() <= PART
                && entry.size() <= ratio_limit.max(SPARSE_ALLOWANCE),
            "expansion limit"
        );
        if entry.is_dir() {
            continue;
        }
        // Sparse XML is common. An already-compressed picture expanding at
        // this ratio must at least have a recognizable image signature.
        if raster(entry.name()) && entry.size() > ratio_limit.max(1024 * 1024) {
            let mut header = [0; 32];
            entry.read_exact(&mut header)?;
            ensure!(image::guess_format(&header).is_ok(), "expansion limit");
        }
        names.push(entry.name().to_owned());
    }
    // A small entry may compress extremely well. Apply the allowance once
    // across the archive too, so many small entries cannot multiply it.
    ensure!(
        total <= compressed.saturating_mul(250).max(SPARSE_ALLOWANCE),
        "expansion limit"
    );
    Ok(names)
}

fn package_paths<'a>(
    z: &mut ZipArchive<&mut File>,
    entries: &Entries<'a>,
    names: &'a [String],
) -> Vec<&'a str> {
    let mut paths = Vec::new();
    if let Some(container) = entries.lookup("META-INF/container.xml")
        && let Ok(bytes) = read(z, container)
        && let Ok(doc) = Document::parse(&decode_markup(&bytes))
    {
        paths.extend(
            doc.descendants()
                .filter(|n| n.has_tag_name("rootfile"))
                .filter_map(|n| entries.resolve("", n.attribute("full-path")?)),
        );
    }
    paths.extend(names.iter().map(String::as_str).filter(|key| root_opf(key)));
    let mut seen = HashSet::new();
    paths.retain(|&path| seen.insert(path));
    paths
}

pub(super) fn pages(file: &mut File, sink: &mut Sink) -> Result<Meta> {
    let mut z = ZipArchive::new(file).context("import_corrupt_archive")?;
    let mut names = checked_names(&mut z)?;
    let mut meta = Meta::default();
    {
        names.retain(|n| visible(n) && raster(n));
        names.sort_by(|a, b| natord::compare_ignore_case(strip_prefix(a), strip_prefix(b)));
        // Decode the first page for the cover. For later pages only check
        // the reader's header limits, without allocating a pixel buffer.
        for n in names {
            let Ok(bytes) = read(&mut z, &n) else {
                continue;
            };
            let Ok(info) = ps_reader_host::validate_image(&bytes) else {
                continue;
            };
            if sink.n == 0 {
                let Ok(page) = decode_raster(bytes) else {
                    continue;
                };
                if thumbnail_height(&page, 480) <= 8192 {
                    meta.cover = Some(page);
                }
            }
            sink.chapter(&n, &n, "", &[], true)?;
            sink.db.execute(
                "UPDATE spine_items SET width=?,height=? WHERE book_id=? AND ordinal=?",
                params![info.width, info.height, sink.id, sink.n - 1],
            )?;
        }
        ensure!(sink.n > 0, "import_no_readable_content (no readable pages)");
        Ok(meta)
    }
}

pub(super) fn prepare(file: &mut File, cover: bool, existing: Option<&Sink>) -> Result<Prepared> {
    file.rewind()?;
    let mut z = ZipArchive::new(file).context("import_corrupt_archive")?;
    let names = checked_names(&mut z)?;
    let entries = Entries::new(names.iter().map(String::as_str))?;
    for opf in package_paths(&mut z, &entries, &names) {
        let Ok(bytes) = read(&mut z, opf) else {
            continue;
        };
        let raw = decode_markup(&bytes);
        let Ok(doc) = Document::parse(&raw) else {
            continue;
        };
        if doc.root_element().has_tag_name("package")
            && let Some(meta) = parse_package(&mut z, cover, existing, &names, &entries, opf, &doc)?
        {
            return Ok(meta);
        }
    }
    bail!("import_no_readable_content (no readable EPUB package)")
}

// Resolve manifest ids first. A stale spine@toc must not mask an otherwise
// usable NCX.
fn toc_documents<'a>(
    package: &Document,
    items: &HashMap<&str, &'a str>,
) -> (Option<&'a str>, Option<&'a str>) {
    let mut nav = None;
    let mut ncx = package
        .descendants()
        .find(|n| n.has_tag_name("spine"))
        .and_then(|n| n.attribute("toc"))
        .and_then(|id| items.get(id.trim()).copied());
    for item in package.descendants().filter(|n| n.has_tag_name("item")) {
        let Some(&path) = item.attribute("id").and_then(|id| items.get(id)) else {
            continue;
        };
        if nav.is_none()
            && item
                .attribute("properties")
                .is_some_and(|s| s.split_ascii_whitespace().any(|property| property == "nav"))
        {
            nav = Some(path);
        }
        if ncx.is_none()
            && item
                .attribute("media-type")
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/x-dtbncx+xml"))
        {
            ncx = Some(path);
        }
    }
    (nav, ncx)
}

fn read_toc(
    z: &mut ZipArchive<&mut File>,
    entries: &Entries,
    path: Option<&str>,
) -> Vec<chapter::TocEntry> {
    let Some(path) = path else {
        return Vec::new();
    };
    let Some(raw) = read(z, path).ok().and_then(|bytes| text::xml(bytes).ok()) else {
        return Vec::new();
    };
    let Ok(doc) = Document::parse(&raw) else {
        return Vec::new();
    };
    // Keep the actual ZIP key for #id. Resolving an empty path relative to
    // the OPF would lose the target or attach it to an unrelated chapter.
    chapter::toc_tree(&doc, path, &|link| {
        entries.resolve(path, link).map(str::to_owned)
    })
}

// Record only requested ids. Walk the reading DOM and the actual stored text
// together once. An unaligned prefix can prove an id exists, but cannot prove
// an offset. Never search for a repeated caption in the chapter text.
fn toc_anchors(
    body: Node,
    lines: &[String],
    entries: &[chapter::Entry],
) -> HashMap<String, Option<(i64, i64)>> {
    let wanted: HashSet<_> = entries
        .iter()
        .map(|entry| entry.id.as_str())
        .filter(|id| !id.is_empty())
        .collect();
    let mut anchors = HashMap::new();
    if wanted.is_empty() {
        return anchors;
    }
    let mut chars = lines
        .iter()
        .enumerate()
        .flat_map(|(p, line)| {
            let mut offset = 0;
            line.chars().map(move |c| {
                let at = (p as i64, offset);
                offset += c.len_utf16() as i64;
                (c, at)
            })
        })
        .filter(|(c, _)| !c.is_whitespace())
        .peekable();
    let mut aligned = true;
    for node in body.descendants() {
        if node.is_element()
            && let Some(id) = epub_notes::identifier(node)
            && wanted.contains(id)
        {
            let at = chars.peek().filter(|_| aligned).map(|(_, at)| *at);
            anchors
                .entry(id.to_owned())
                .and_modify(|p| *p = None)
                .or_insert(at);
        }
        if aligned && node.is_text() {
            for c in node
                .text()
                .unwrap_or_default()
                .chars()
                .filter(|c| !c.is_whitespace())
            {
                if chars.next().map(|(stored, _)| stored) != Some(c) {
                    aligned = false;
                    break;
                }
            }
        }
    }
    anchors
}

fn logical_catalog(
    chapters: &[Chapter],
    tree: &[chapter::TocEntry],
    nav_entries: &HashSet<(Option<String>, String, String)>,
) -> Vec<ps_db::ReaderTocNode> {
    let spine: Vec<_> = chapters
        .iter()
        .map(|ch| catalog::CatalogPage {
            chapter_key: &ch.key,
            title_meta: &ch.title_meta,
            role: None,
        })
        .collect();
    let by_path: HashMap<_, _> = chapters
        .iter()
        .enumerate()
        .map(|(i, ch)| (ch.key.as_str(), i))
        .collect();
    let mut navigation = Vec::with_capacity(tree.len());
    let mut parents = vec![None; tree.len()];
    for entry in tree {
        // Keep children of rejected targets under their nearest valid parent.
        let parent_index = entry.parent.and_then(|p| parents[p]);
        parents[entry.order] = parent_index;
        let fragment = (!entry.fragment.is_empty()).then_some(entry.fragment.as_str());
        let target = if let Some(path) = entry.path.as_deref() {
            let Some(&index) = by_path.get(path) else {
                continue;
            };
            let at = if let Some(id) = fragment {
                let Some(at) = chapters[index].toc_anchors.get(id) else {
                    continue;
                };
                *at
            } else {
                None
            };
            Some(catalog::ReaderTocTarget {
                chapter_key: path.to_owned(),
                chapter_index: index as i64,
                paragraph_index: at.map(|p| p.0),
                start_utf16: at.map(|p| p.1),
            })
        } else {
            // A broken leaf is not a volume.
            if tree
                .get(entry.order + 1)
                .is_none_or(|n| n.parent != Some(entry.order))
            {
                continue;
            }
            None
        };
        let source = if nav_entries.contains(&toc_identity(entry)) {
            catalog::NavSource::Nav
        } else {
            catalog::NavSource::Ncx
        };
        parents[entry.order] = Some(navigation.len());
        navigation.push(catalog::NavEntry {
            parent_index,
            title: &entry.label,
            source,
            target,
            fragment,
            role: None,
        });
    }
    // The database allocates the durable generation on a changed snapshot.
    let built = catalog::build_catalog(1, &spine, &navigation);
    built
        .nodes
        .into_iter()
        .map(|node| ps_db::ReaderTocNode {
            id: node.id,
            parent_id: node.parent_id,
            order: node.order,
            depth: node.depth,
            // The v6 role column carries the specific page role. The window
            // maps it back to the broader logical kind for the reader.
            kind: if node.kind == "auxiliary" && node.title_source != "continuation" {
                node.role.unwrap_or(node.kind)
            } else {
                node.kind
            },
            title: node.title,
            title_source: node.title_source,
            target: node.target.map(|at| ps_db::ReaderTocTarget {
                chapter_key: at.chapter_key,
                chapter_index: at.chapter_index,
                paragraph_index: at.paragraph_index,
                start_utf16: at.start_utf16,
            }),
            end_target: None,
            fragment: node.fragment,
            count_as_chapter: node.count_as_chapter,
            default_collapsed: node.default_collapsed,
        })
        .collect()
}

fn toc_identity(entry: &chapter::TocEntry) -> (Option<String>, String, String) {
    (
        entry.path.clone(),
        entry.fragment.clone(),
        entry.label.clone(),
    )
}

#[cfg(test)]
mod catalog_import_tests {
    use super::*;

    #[test]
    fn missing_manifest_ids_do_not_block_ncx() {
        let doc = Document::parse(
            r#"<package><manifest><item id="gone" properties="nav"/>
            <item id="n" properties="scripted nav"/>
            <item id="x" media-type="application/x-dtbncx+xml"/>
            </manifest><spine toc="missing"/></package>"#,
        )
        .unwrap();
        let items = HashMap::from([("n", "nav.xhtml"), ("x", "index.ncx")]);
        assert_eq!(
            toc_documents(&doc, &items),
            (Some("nav.xhtml"), Some("index.ncx"))
        );
    }

    #[test]
    fn anchor_offsets_follow_stored_utf16_and_reject_missing_ids() {
        let doc =
            Document::parse(r#"<body><p>𠀀<a id="a"/>甲</p><p id="b">乙</p></body>"#).unwrap();
        let entries = ["a", "b", "missing"].map(|id| chapter::Entry {
            id: id.into(),
            label: String::new(),
        });
        let anchors = toc_anchors(doc.root_element(), &["𠀀甲".into(), "乙".into()], &entries);
        assert_eq!(anchors["a"], Some((0, 2)));
        assert_eq!(anchors["b"], Some((1, 0)));
        assert!(!anchors.contains_key("missing"));
        let changed = toc_anchors(doc.root_element(), &["另文".into()], &entries);
        assert_eq!(changed["a"], None);
    }

    #[test]
    fn local_fragment_keeps_the_navigation_document_key() {
        let doc = Document::parse(r##"<nav><ol><li><a href="#part">第一卷</a></li></ol></nav>"##)
            .unwrap();
        let tree = chapter::toc_tree(&doc, "OPS/nav.xhtml", &|_| None);
        assert_eq!(tree[0].path.as_deref(), Some("OPS/nav.xhtml"));
        assert_eq!(tree[0].fragment, "part");
    }
}

fn parse_package<'a>(
    z: &mut ZipArchive<&mut File>,
    cover: bool,
    existing: Option<&Sink>,
    names: &'a [String],
    entries: &Entries<'a>,
    opf: &'a str,
    doc: &Document,
) -> Result<Option<Prepared>> {
    let mut chapters = Vec::new();
    let mut meta = Meta::default();
    let mut rasters = Rasters::from_manifest(doc, entries, opf);
    let mut items = HashMap::new();
    let mut documents = HashSet::new();
    let mut explicit = Vec::new();
    let mut legacy = Vec::new();
    let mut guide = Vec::new();
    let mut likely = Vec::new();
    for n in doc.descendants().filter(|n| n.is_element()) {
        match n.tag_name().name() {
            "title" if meta.title.is_empty() => meta.title = value(n),
            "creator" => {
                if !meta.author.is_empty() {
                    meta.author.push_str(", ");
                }
                meta.author.push_str(&value(n));
            }
            "publisher" => meta.publisher = value(n),
            "language" => meta.language = value(n),
            "description" => meta.description = value(n),
            "identifier" => {
                let s = value(n);
                if s.to_lowercase().contains("isbn")
                    || n.attributes()
                        .any(|a| a.value().eq_ignore_ascii_case("isbn"))
                    || matches!(s.len(), 10 | 13)
                {
                    meta.isbn = s.rsplit(':').next().unwrap_or_default().to_owned();
                }
            }
            "meta"
                if n.attribute("name")
                    .is_some_and(|s| s.eq_ignore_ascii_case("cover")) =>
            {
                if let Some(content) = n.attribute("content") {
                    legacy.push(content.trim());
                }
            }
            "reference"
                if n.attribute("type")
                    .is_some_and(|s| s.eq_ignore_ascii_case("cover")) =>
            {
                if let Some(key) = n.attribute("href").and_then(|s| entries.resolve(opf, s)) {
                    guide.push(key);
                }
            }
            "meta" if n.attribute("property") == Some("rendition:layout") => {
                meta.fixed = value(n) == "pre-paginated"
            }
            "item" => {
                let Some(path) = n.attribute("href").and_then(|s| entries.resolve(opf, s)) else {
                    continue;
                };
                let id = n.attribute("id").unwrap_or_default();
                if !id.is_empty() && items.contains_key(id) {
                    continue;
                }
                if n.attribute("properties")
                    .unwrap_or_default()
                    .split_whitespace()
                    .any(|s| s.eq_ignore_ascii_case("cover-image"))
                {
                    explicit.push(path);
                }
                if (id.to_ascii_lowercase().contains("cover")
                    || path.to_ascii_lowercase().contains("cover"))
                    && rasters.declared.contains_key(path)
                {
                    likely.push(path);
                }
                if !id.is_empty() {
                    items.insert(id, path);
                    let is_document = match n.attribute("media-type") {
                        Some(mime) => matches!(
                            mime.trim().to_ascii_lowercase().as_str(),
                            "application/xhtml+xml" | "text/html" | "application/xml" | "text/xml"
                        ),
                        None => path.rsplit_once('.').is_some_and(|(_, ext)| {
                            matches!(
                                ext.to_ascii_lowercase().as_str(),
                                "xhtml" | "html" | "htm" | "xml"
                            )
                        }),
                    };
                    if is_document {
                        documents.insert(path);
                    }
                }
            }
            _ => {}
        }
    }
    let legacy = legacy
        .into_iter()
        .filter_map(|s| items.get(s).copied().or_else(|| entries.resolve(opf, s)));
    let manifest: HashSet<_> = items.values().copied().collect();
    let mut first = Vec::new();
    let mut later = Vec::new();
    let (nav_path, ncx_path) = toc_documents(doc, &items);
    let nav = read_toc(z, entries, nav_path);
    let nav_entries = nav.iter().map(toc_identity).collect();
    let ncx = read_toc(z, entries, ncx_path.filter(|path| Some(*path) != nav_path));
    let tree = chapter::merge_toc(nav, ncx);
    // Only physical title lookup is grouped by path. The logical catalog
    // retains global preorder, grouping nodes and repeated document targets.
    let toc = chapter::toc_by_path(&tree);
    let mut seen = HashSet::new();
    let mut titles: HashSet<String> = HashSet::new();
    let mut notes = epub_notes::Notes::default();
    let mut publisher = publisher_layout::Publisher::new(doc, opf, entries);
    let mut image_styles = ImageStyles::new(doc, opf, entries);
    let mut ordinals = Vec::new();
    let mut has_styles = false;
    let mut incomplete = false;
    let mut missing_view = false;
    // Only open the auxiliary spine if the main spine yielded no usable
    // chapters. Notes-only repair follows the stored layout from either pass.
    for auxiliary in [false, true] {
        if auxiliary && !chapters.is_empty() {
            break;
        }
        for n in doc.descendants().filter(|n| n.has_tag_name("itemref")) {
            let non_linear = n
                .attribute("linear")
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("no"));
            if non_linear != auxiliary {
                continue;
            }
            let Some(&key) = n.attribute("idref").and_then(|id| items.get(id)) else {
                continue;
            };
            if !seen.insert(key) {
                continue;
            }
            let candidates = if chapters.is_empty() {
                &mut first
            } else {
                &mut later
            };
            if rasters.candidate(key) {
                candidates.push(key);
                if rasters.readable(z, key) {
                    let title = if chapters.is_empty() || explicit.contains(&key) {
                        ps_db::title_metadata("封面", chapters.len(), "page_role")
                    } else {
                        ps_db::title_metadata("", chapters.len(), "generated")
                    };
                    let mut page = Chapter::page(key, title);
                    page.size = read(z, key)
                        .and_then(|bytes| ps_reader_host::validate_image(&bytes))
                        .ok()
                        .map(|i| (i.width, i.height));
                    ordinals.push(chapters.len());
                    chapters.push(page);
                }
                continue;
            }
            let Ok(bytes) = read(z, key) else { continue };
            if image::guess_format(&bytes).is_ok() {
                continue;
            }
            // A corrupt document has no trustworthy source offsets. Treat it
            // like an unreadable spine item, never feed rejected XML to HTML recovery.
            let Ok(raw) = page_xml(bytes) else { continue };
            let mut repaired = String::new();
            let Ok(x) = parse_page(&raw, &mut repaired) else {
                continue;
            };
            let body = x
                .descendants()
                .find(|n| n.has_tag_name("body"))
                .unwrap_or(x.root_element());
            let layout = n.attribute("properties").unwrap_or_default();
            let fixed = layout.contains("layout-pre-paginated")
                || meta.fixed && !layout.contains("layout-reflowable");
            let (paths, refs) = image_sources(key, body, entries, z, &mut rasters, Some(&manifest));
            let rules = if paths.is_empty() {
                ImageRules::default()
            } else {
                image_styles.load(body, key, entries, z)
            };
            let mut page =
                SegmentedChapter::extract(body, fixed, paths, refs, z, &mut rasters, rules);
            candidates.extend(image_links(body).filter_map(|src| entries.resolve(key, src)));
            let has_image = !page.note_slots.is_empty();
            let lines = &page.chapter.lines;
            let own_title = x
                .descendants()
                .find(|n| {
                    n.has_tag_name("title") && n.parent().is_some_and(|p| p.has_tag_name("head"))
                })
                .map(value)
                .filter(|t| !t.is_empty() && titles.insert(t.clone()));
            let mut title_meta = chapter::metadata(
                body,
                lines,
                toc.get(key)
                    .and_then(|entries| chapter::title_from_toc(&x, entries)),
                own_title,
                key,
                chapters.len(),
                fixed,
            );
            if chapters.is_empty()
                && !lines.iter().any(|s| has_visible_text(s))
                && (has_image || image_links(body).next().is_some())
            {
                title_meta = ps_db::title_metadata("封面", 0, "page_role");
            }
            let title = title_meta["navigationTitle"].as_str().unwrap().to_owned();
            if !has_image && !lines.iter().any(|s| has_visible_text(s)) {
                // Some EPUB 2 cover pages point at a single unlisted raster.
                // Only a known extension may qualify for this standalone fallback.
                let mut images = image_links(body);
                if let Some(name) = images.next().and_then(|src| entries.resolve(key, src))
                    && images.next().is_none()
                    && raster(name)
                    && !manifest.contains(name)
                    && seen.insert(name)
                    && rasters.readable(z, name)
                {
                    ordinals.push(chapters.len());
                    chapters.push(Chapter::page(name, title_meta));
                }
                continue;
            }
            let mut matching_layout = true;
            let ordinal = if let Some(sink) = existing {
                let Some((index, spine)) = sink
                    .db
                    .query_row(
                        "SELECT ordinal,id FROM spine_items WHERE book_id=? AND href=?",
                        params![sink.id, key],
                        |r| Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?)),
                    )
                    .optional()?
                else {
                    continue;
                };
                let stored = ps_db::content::read_chapter_content(sink.db, &spine)?.paragraphs;
                matching_layout = stored == page.chapter.lines;
                page.chapter.lines = stored;
                index
            } else {
                chapters.len()
            };
            ordinals.push(ordinal);
            let reading = page.reading_source(body);
            let view = reading.as_deref().and_then(|xml| Document::parse(xml).ok());
            let usable = reading.is_none() || view.is_some();
            let body = view
                .as_ref()
                .map(|doc| {
                    doc.descendants()
                        .find(|n| n.has_tag_name("body"))
                        .unwrap_or(doc.root_element())
                })
                .unwrap_or(body);
            let lines = &page.chapter.lines;
            if usable {
                if nav_path == Some(key) {
                    notes.mark_toc(ordinal);
                }
                let links = epub_notes::references(body, key, entries, &documents);
                let slots = if matching_layout {
                    page.note_slots.as_slice()
                } else {
                    &[]
                };
                notes.collect(ordinal, body, links, lines, slots, &title);
            } else {
                // The source DOM still contains dropped images. Its occurrences
                // cannot be paired with the dense slots from the reading view.
                missing_view = true;
            }
            // Empty paragraphs are a successful extraction. A skipped chapter
            // (alignment or resource budget) is explicitly unavailable.
            let data = match publisher.chapter(z, entries, body, key, lines, fixed) {
                Some((data, styled)) => {
                    has_styles |= styled;
                    data
                }
                None => {
                    incomplete = true;
                    r#"{"unavailable":true}"#.into()
                }
            };
            chapters.push(Chapter {
                key: key.into(),
                toc_anchors: toc
                    .get(key)
                    .map_or_else(HashMap::new, |entries| toc_anchors(body, lines, entries)),
                title,
                title_meta,
                presentation: Some(data),
                ..page.finish()
            });
        }
    }
    if chapters.is_empty() {
        return Ok(None);
    }
    let targets = chapters
        .iter()
        .zip(&ordinals)
        .map(|(c, i)| (c.key.as_str(), (*i, c.lines.as_slice())))
        .collect();
    let (resolved, semantic_complete) = notes.resolve(z, entries, &targets)?;
    let indices: HashMap<_, _> = ordinals
        .into_iter()
        .enumerate()
        .map(|(i, n)| (n, i))
        .collect();
    for note in resolved {
        chapters[indices[&note.chapter]].notes.push(note);
    }
    if cover {
        meta.cover = find_cover(
            z,
            entries,
            &rasters,
            explicit
                .into_iter()
                .chain(legacy)
                .chain(guide)
                .chain(first)
                .chain(likely)
                .chain(later)
                .chain(
                    names
                        .iter()
                        .map(String::as_str)
                        .filter(|s| rasters.candidate(s) && visible(s)),
                ),
        );
    }
    Ok(Some(Prepared {
        semantic_complete: semantic_complete && !missing_view,
        meta,
        catalog: logical_catalog(&chapters, &tree, &nav_entries),
        chapters,
        presentation: publisher.finish(has_styles, incomplete),
    }))
}

/// Replay exactly the importer's spine selection in a write-isolated mode.
pub fn repair_publisher_styles(p: &Partition, book: &str, file: &mut File) -> Result<()> {
    ensure!(p.scope == "device" && file.metadata()?.len() <= MAX);
    let stamp = file.metadata()?.modified().ok();
    let (identity, count): (String, usize) = p.db.query_row(
        "SELECT stable_identity,(SELECT count(*) FROM spine_items WHERE book_id=?1)
         FROM local_books WHERE id=?1 AND source_kind='local' AND format IN ('EPUB','FIXED_EPUB')
         AND status!='taken_down' AND availability='ready'",
        [book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    file.rewind()?;
    let mut hash = Sha256::new();
    let size = std::io::copy(&mut file.take(MAX + 1), &mut hash)?;
    ensure!(
        size <= MAX && format!("sha256:{:x}:{size}", hash.finalize()) == identity,
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "source changed")
    );
    let prepared = prepare(file, false, None)?;
    ensure!(prepared.chapters.len() == count, "EPUB spine changed");
    let tx = p.db.unchecked_transaction()?;
    let sink = Sink::new(&tx, book)?;
    let mut matched = vec![];
    for (i, ch) in prepared.chapters.iter().enumerate() {
        let spine:String=tx.query_row("SELECT id FROM spine_items WHERE book_id=?1 AND ordinal=?2 AND href=?3 AND coalesce(stable_chapter_key,href)=?3
            AND coalesce(html,ps_inflate(html_blob))=?4 AND coalesce(paragraphs_json,ps_inflate(paragraphs_blob))=?5 AND kind=?6 AND content_digest=?7",
            params![book,i,ch.key,ch.html,serde_json::to_string(&ch.lines)?,if ch.comic{"comic_page"}else{"chapter"},format!("{:x}",Sha256::digest(&ch.html))],|r|r.get(0)).context("EPUB anchors changed")?;
        matched.push(spine);
    }
    for (ch, spine) in prepared.chapters.iter().zip(matched) {
        ch.style(&tx, &spine)?;
    }
    prepared.presentation.save(&sink)?;
    if prepared.semantic_complete {
        // A sidecar repair must not bump a current semantic generation. Restore
        // its expected link count, then let the upgrader handle any older rows.
        upgrade::stamp_presentation(&sink, prepared.link_count())?;
        prepared.publish_upgrade(&tx, book, None, false)?;
        prepared.refresh_catalog(&sink)?;
    }

    ensure!(
        file.metadata()?.len() == size && file.metadata()?.modified().ok() == stamp,
        "source changed during extraction"
    );
    tx.commit()?;
    Ok(())
}

// Sheet::compute exposes typography and absolute boxes, but drops normal-flow
// dimensions. Read just the sizing declarations from the same local sheets.
// Never evaluate URLs, functions, imports or publisher-supplied markup.
#[derive(Default)]
struct ImageStyles<'a> {
    sheets: HashSet<&'a str>,
    budget: usize,
}

impl<'a> ImageStyles<'a> {
    fn new(doc: &Document, opf: &str, entries: &Entries<'a>) -> Self {
        let sheets = doc
            .descendants()
            .filter(|n| {
                n.has_tag_name("item")
                    && n.parent().is_some_and(|p| p.has_tag_name("manifest"))
                    && n.attribute("media-type")
                        .is_some_and(|s| s.eq_ignore_ascii_case("text/css"))
            })
            .filter_map(|n| entries.resolve(opf, n.attribute("href")?))
            .collect();
        Self {
            sheets,
            budget: 128 << 20,
        }
    }

    fn load(
        &mut self,
        body: Node,
        key: &str,
        entries: &Entries,
        z: &mut ZipArchive<&mut File>,
    ) -> ImageRules {
        let mut rules = ImageRules::default();
        let mut left = self.budget.min(2 << 20);
        for n in body
            .document()
            .descendants()
            .filter(|n| n.has_tag_name("style") || n.has_tag_name("link"))
            .take(32)
        {
            let bytes;
            let css = if n.has_tag_name("style") {
                Cow::Borrowed(n.text().unwrap_or_default())
            } else {
                if !n
                    .attribute("rel")
                    .is_some_and(|v| v.eq_ignore_ascii_case("stylesheet"))
                {
                    continue;
                }
                let Some(path) = n
                    .attribute("href")
                    .filter(|v| !v.contains(':'))
                    .and_then(|href| entries.resolve(key, href))
                    .filter(|path| self.sheets.contains(path))
                else {
                    continue;
                };
                if z.by_name(path).map_or(true, |f| f.size() > left as u64) {
                    continue;
                }
                let Ok(data) = read(z, path) else { continue };
                bytes = data;
                decode_markup(&bytes)
            };
            if css.len() <= left {
                left -= css.len();
                self.budget -= css.len();
                rules.parse(&css);
            }
        }
        rules.rules.sort_by_key(|rule| rule.specificity);
        rules
    }
}

type ImageFields = HashMap<String, String>;

fn image_declarations(p: &mut cssparser::Parser) -> ImageFields {
    use cssparser::{Delimiter, ParseError, Token};
    let mut fields = HashMap::new();
    for _ in 0..128 {
        if p.is_exhausted() {
            break;
        }
        let _: Result<(), ParseError<'_, ()>> =
            p.parse_until_after(Delimiter::Semicolon, |value| {
                let key = value.expect_ident_cloned()?.to_ascii_lowercase();
                if !matches!(
                    key.as_str(),
                    "display" | "width" | "height" | "max-width" | "max-height" | "vertical-align"
                ) {
                    return Err(value.new_custom_error(()));
                }
                value.expect_colon()?;
                let scalar = match value.next()? {
                    Token::Ident(v) => v.to_ascii_lowercase().to_string(),
                    Token::Dimension { value, unit, .. } => {
                        format!("{value}{}", unit.to_ascii_lowercase())
                    }
                    Token::Percentage { unit_value, .. } => format!("{}%", unit_value * 100.),
                    Token::Number { value, .. } if *value == 0. => "0".into(),
                    _ => return Err(value.new_custom_error(())),
                };
                value.expect_exhausted()?;
                if scalar.len() <= 64 {
                    fields.insert(key, scalar);
                }
                Ok(())
            });
    }
    fields
}

// Bound the selector subset to tag, id, class, descendant and child selectors.
// Unsupported selectors are ignored in full, never broadened to their suffix.
struct ImageRule {
    path: Vec<String>,
    specificity: (usize, usize, usize),
    fields: std::rc::Rc<ImageFields>,
}

impl ImageRule {
    fn matches(&self, mut n: Node) -> bool {
        fn compound(n: Node, word: &str) -> bool {
            let tag = word.split(['.', '#']).next().unwrap_or_default();
            if !matches!(tag, "" | "*") && !n.tag_name().name().eq_ignore_ascii_case(tag) {
                return false;
            }
            let mut suffix = &word[tag.len()..];
            while !suffix.is_empty() {
                let rest = &suffix[1..];
                let end = rest.find(['.', '#']).unwrap_or(rest.len());
                let name = &rest[..end];
                let matched = if suffix.starts_with('#') {
                    n.attribute("id") == Some(name)
                } else {
                    n.attribute("class")
                        .filter(|s| s.len() <= 1024)
                        .is_some_and(|s| s.split_ascii_whitespace().any(|v| v == name))
                };
                if name.is_empty() || !matched {
                    return false;
                }
                suffix = &rest[end..];
            }
            true
        }
        let mut parts = self.path.iter().rev();
        if !compound(n, parts.next().unwrap()) {
            return false;
        }
        while let Some(part) = parts.next() {
            let (word, depth) = if part == ">" {
                let Some(parent) = parts.next() else {
                    return false;
                };
                (parent, 1)
            } else {
                (part, 32)
            };
            let Some(parent) = n
                .ancestors()
                .skip(1)
                .take(depth)
                .find(|p| p.is_element() && compound(*p, word))
            else {
                return false;
            };
            n = parent;
        }
        true
    }
}

#[derive(Default)]
struct ImageRules {
    rules: Vec<ImageRule>,
    work: usize,
}

// A paragraph can contain a plate, its marker and a separate line of prose.
// Only lend inline context to occurrences bracketed by words in one text run.
// Explicit glyph, formula, size and link evidence is collected independently.
fn prose_images(body: Node) -> HashSet<roxmltree::NodeId> {
    let mut result = HashSet::new();
    let mut pending = Vec::new();
    let mut left = false;
    let mut end = 0;
    let mut skip = 0;
    for node in body.descendants() {
        let pos = node.range().start;
        if pos < skip {
            continue;
        }
        let tag = node.tag_name().name();
        if matches!(tag, "figure" | "figcaption" | "caption" | "dd") || chapter::definition(node) {
            skip = node.range().end;
            pending.clear();
            left = false;
            continue;
        }
        if matches!(
            tag,
            "rt" | "rp" | "rtc" | "template" | "script" | "style" | "sup" | "math"
        ) || epub_notes::noteref(node)
        {
            skip = node.range().end;
            continue;
        }
        let block = matches!(
            tag,
            "p" | "div" | "li" | "td" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6"
        );
        if block || matches!(tag, "br" | "hr") {
            if block {
                end = node.range().end;
            }
            pending.clear();
            left = false;
            continue;
        }
        if pos >= end {
            continue;
        }
        if is_image(node) && left {
            pending.push(node.id());
        } else if node.is_text()
            && text::prose_word(node.text().unwrap_or_default())
            && !node
                .ancestors()
                .any(|a| matches!(a.tag_name().name(), "svg" | "image"))
        {
            result.extend(pending.drain(..));
            left = true;
        }
    }
    result
}

impl ImageRules {
    fn parse(&mut self, css: &str) {
        use cssparser::{Delimiter, ParseError, Parser, ParserInput, Token};
        let mut input = ParserInput::new(css);
        let mut p = Parser::new(&mut input);
        while !p.is_exhausted() && self.rules.len() < 2048 {
            let head: Result<_, ParseError<'_, ()>> =
                p.parse_until_before(Delimiter::CurlyBracketBlock | Delimiter::Semicolon, |p| {
                    p.skip_whitespace();
                    let start = p.position();
                    while p.next().is_ok() {}
                    Ok(p.slice_from(start))
                });
            if !matches!(p.next(), Ok(Token::CurlyBracketBlock)) {
                continue;
            }
            let Ok(head) = head else { continue };
            if head.len() > 2048 || head.trim_start().starts_with('@') {
                continue;
            }
            let Ok(fields) = p.parse_nested_block::<_, _, ()>(|p| Ok(image_declarations(p))) else {
                continue;
            };
            if fields.is_empty() {
                continue;
            }
            let fields = std::rc::Rc::new(fields);
            for selector in head.split(',').take(2048 - self.rules.len()) {
                if selector.len() > 256
                    || !selector.chars().all(|c| {
                        c.is_alphanumeric() || c.is_ascii_whitespace() || ".#-_*>".contains(c)
                    })
                {
                    continue;
                }
                let path: Vec<_> = selector
                    .replace('>', " > ")
                    .split_ascii_whitespace()
                    .map(str::to_owned)
                    .collect();
                if path.is_empty() || path.len() > 16 || path.last().is_some_and(|v| v == ">") {
                    continue;
                }
                let tags = path
                    .iter()
                    .filter(|s| !s.starts_with(['.', '#', '>', '*']))
                    .count();
                self.rules.push(ImageRule {
                    path,
                    specificity: (
                        selector.matches('#').count(),
                        selector.matches('.').count(),
                        tags,
                    ),
                    fields: fields.clone(),
                });
            }
        }
    }

    fn compute(&mut self, node: Node) -> ImageFields {
        let mut fields = ImageFields::new();
        for key in ["width", "height", "display", "vertical-align"] {
            if let Some(raw) = node.attribute(key).filter(|v| v.len() <= 64) {
                fields.insert(key.into(), raw.trim().to_ascii_lowercase());
            }
        }
        self.work += self.rules.len() + 1;
        if self.work <= 8_000_000 {
            for rule in &self.rules {
                if rule.matches(node) {
                    fields.extend(rule.fields.iter().map(|(k, v)| (k.clone(), v.clone())));
                }
            }
        }
        if let Some(css) = node.attribute("style").filter(|s| s.len() <= 4096) {
            fields.extend(image_declarations(&mut cssparser::Parser::new(
                &mut cssparser::ParserInput::new(css),
            )));
        }
        fields
    }
}

fn length_em(raw: &str) -> Option<f32> {
    let (value, scale) = if let Some(n) = raw.strip_suffix("rem").or_else(|| raw.strip_suffix("em"))
    {
        (n, 1.)
    } else if let Some(n) = raw.strip_suffix("pt") {
        (n, 12.)
    } else {
        (raw.strip_suffix("px").unwrap_or(raw), 16.)
    };
    let em = value.parse::<f32>().ok()? / scale;
    (em.is_finite() && em > 0.).then_some(em)
}

// An SVG image's width/height may be in viewBox coordinates. Prefer the
// viewport's rendered size and keep the inner box as fallback evidence.
struct ImageEvidence<'a> {
    element: ImageFields,
    viewport: ImageFields,
    alt: &'a str,
    linked: bool,
    figure: bool,
    definition: bool,
    reference: bool,
    prose: bool,
}

impl<'a> ImageEvidence<'a> {
    fn capture(node: Node<'a, '_>, rules: &mut ImageRules) -> Self {
        let svg = node.ancestors().find(|n| n.has_tag_name("svg"));
        let label = |n: Node<'a, '_>| {
            ["alt", "aria-label", "title"]
                .into_iter()
                .filter_map(|name| n.attribute(name))
                .find(|s| !s.trim().is_empty())
        };
        let alt = label(node)
            .or_else(|| svg.and_then(label))
            .or_else(|| svg?.children().find(|n| n.has_tag_name("title"))?.text())
            .or_else(|| svg?.children().find(|n| n.has_tag_name("desc"))?.text())
            .unwrap_or_default()
            .trim();
        let mut evidence = Self {
            element: rules.compute(node),
            viewport: svg.map(|s| rules.compute(s)).unwrap_or_default(),
            alt,
            linked: false,
            figure: false,
            definition: false,
            reference: false,
            prose: false,
        };
        for a in node.ancestors().filter(|a| a.is_element()) {
            let tag = a.tag_name().name();
            evidence.linked |= tag == "a" && a.has_attribute("href");
            evidence.reference |= epub_notes::noteref(a);
            evidence.definition |= chapter::definition(a) || tag == "dd";
            evidence.figure |= tag == "figure";
            for word in [
                a.attribute("class"),
                a.attribute("role"),
                a.attribute(("http://www.idpf.org/2007/ops", "type")),
            ]
            .into_iter()
            .flatten()
            .flat_map(str::split_ascii_whitespace)
            {
                evidence.figure |= matches!(
                    word.to_ascii_lowercase().trim_start_matches("doc-"),
                    "cover" | "cover-image" | "figure" | "illustration"
                );
            }
        }
        evidence.reference &= !evidence.definition;
        evidence
    }

    fn field(&self, key: &str) -> Option<&str> {
        self.viewport
            .get(key)
            .or_else(|| self.element.get(key))
            .map(String::as_str)
    }

    fn size(&self, dimension: &str, maximum: &str) -> Option<f32> {
        let natural = self.field(dimension).and_then(length_em);
        let limit = self.field(maximum).and_then(length_em);
        match (natural, limit) {
            (Some(n), Some(max)) => Some(n.min(max)),
            _ => natural.or(limit),
        }
    }

    fn classify(
        &self,
        node: Node,
        raster: Option<&images::Raster>,
        fixed: bool,
    ) -> images::Classification {
        let width = self.size("width", "max-width");
        let height = self.size("height", "max-height");
        let display_hint = images::DisplayHint {
            display: self.field("display").map(Into::into),
            width_em: width,
            height_em: height,
            max_width_em: self.field("max-width").and_then(length_em),
            max_height_em: self.field("max-height").and_then(length_em),
            vertical_align: self.field("vertical-align").map(Into::into),
            in_definition_zone: self.definition,
            in_reference_zone: self.reference,
            is_explicit_link: self.linked,
            is_figure_context: self.figure,
            in_prose: self.prose,
        };
        // A readable header need not yield a decodable raster. Retain DOM/CSS
        // evidence without fabricating intrinsic dimensions or a glyph mask.
        let unknown = images::Raster::default();
        images::classify_detailed(node, raster.unwrap_or(&unknown), fixed, &display_hint)
    }
}

fn image_sources<'a>(
    key: &str,
    body: roxmltree::Node<'_, '_>,
    entries: &Entries<'a>,
    z: &mut ZipArchive<&mut File>,
    rasters: &mut Rasters<'a>,
    manifest: Option<&HashSet<&str>>,
) -> (Vec<&'a str>, HashMap<String, usize>) {
    let mut paths = Vec::new();
    let mut refs = HashMap::new();
    for src in image_links(body) {
        let Some(name) = entries.resolve(key, src) else {
            continue;
        };
        if refs.contains_key(src) {
            continue;
        }
        // Preserve sparse resource ordinals in every package-backed path.
        // Without a matching package only verified images can be bound.
        let allowed = match manifest {
            Some(items) => items.contains(name) && (raster(name) || rasters.readable(z, name)),
            None => rasters.readable(z, name),
        };
        if allowed {
            refs.insert(src.to_owned(), paths.len());
            paths.push(name);
        }
    }

    (paths, refs)
}

struct Occurrence<'a> {
    source: std::ops::Range<usize>,
    image: Option<usize>,
    detail: images::Classification,
    alt: &'a str,
    bound: bool,
}

// The sanitizer may drop an element. Give each source its own temporary URL
// so even two occurrences of one raster cannot consume one another's hints.
fn normalize_image_wrappers<'a>(fragment: &'a str, body: Node) -> Cow<'a, str> {
    use std::fmt::Write;
    let base = body.range().start;
    let mut out = String::new();
    let mut cursor = 0;
    let mut occurrence = 0;
    for node in body.descendants() {
        let tag = node.tag_name().name();
        if !matches!(tag, "svg" | "image" | "img") && !synthetic_icon(node) {
            continue;
        }
        let range = node.range();
        if range.start - base < cursor {
            continue;
        }
        if tag == "img" {
            if let Some(src) = node.attribute_node("src") {
                let attr = src.range();
                out.push_str(&fragment[cursor..attr.start - base]);
                write!(out, "src=\"occ-{occurrence}\"").unwrap();
                cursor = attr.end - base;
            }
            occurrence += 1;
            continue;
        }
        out.push_str(&fragment[cursor..range.start - base]);
        // Replace the whole SVG, including its non-reading title/description.
        // Preserve every inner image, including missing sources, in DOM order.
        for _ in node.descendants().filter(|n| is_image(*n)) {
            write!(out, "<img src=\"occ-{occurrence}\"/>").unwrap();
            occurrence += 1;
        }
        cursor = range.end - base;
    }
    if cursor == 0 {
        return Cow::Borrowed(fragment);
    }
    out.push_str(&fragment[cursor..]);
    Cow::Owned(out)
}

fn is_image(node: Node) -> bool {
    matches!(node.tag_name().name(), "img" | "image")
}

fn image_markup(fragment: &str, sources: Vec<Option<usize>>) -> String {
    ps_reader_host::sanitize_images(fragment, move |src| {
        let occurrence = src.strip_prefix("occ-")?.parse::<usize>().ok()?;
        sources.get(occurrence)?.map(|i| format!("psimg:{i}"))
    })
}

struct SegmentedChapter {
    chapter: Chapter,
    // Parallel only until Notes::collect has consumed its dense DOM view.
    note_slots: Vec<ps_reader_host::ImageSlot>,
    hints: Vec<(images::Classification, String)>,
    skipped: Vec<std::ops::Range<usize>>,
}

impl SegmentedChapter {
    fn extract<'a>(
        body: Node,
        fixed: bool,
        paths: Vec<&'a str>,
        refs: HashMap<String, usize>,
        z: &mut ZipArchive<&mut File>,
        rasters: &mut Rasters<'a>,
        mut rules: ImageRules,
    ) -> Self {
        let mut chapter = Chapter::default();
        let mut readable = HashMap::new();
        for (i, path) in paths.into_iter().enumerate() {
            if rasters.readable(z, path) {
                let raster = read(z, path)
                    .ok()
                    .and_then(|bytes| images::Raster::inspect(&bytes).ok());
                readable.insert(i, chapter.images.len());
                chapter.images.push((i, path.into(), raster));
            }
        }

        let prose = if refs.is_empty() {
            HashSet::new()
        } else {
            prose_images(body)
        };
        // Capture evidence on the original nodes, before any SVG flattening.
        let mut occurrences: Vec<_> = body
            .descendants()
            .filter(|n| is_image(*n))
            .map(|node| {
                let image = image_source(node).and_then(|src| refs.get(src)).copied();
                let mut evidence = ImageEvidence::capture(node, &mut rules);
                evidence.prose = prose.contains(&node.id());
                let raster = image
                    .and_then(|i| readable.get(&i))
                    .and_then(|&index| chapter.images[index].2.as_ref());
                Occurrence {
                    source: node.range(),
                    image,
                    detail: evidence.classify(node, raster, fixed),
                    alt: evidence.alt,
                    bound: false,
                }
            })
            .collect();
        let fragment = &body.document().input_text()[body.range()];
        let normalized = normalize_image_wrappers(fragment, body);
        let indexed = image_markup(
            &normalized,
            occurrences
                .iter()
                .enumerate()
                .map(|(id, hint)| hint.image.map(|_| id))
                .collect(),
        );
        let segments = ps_reader_host::classified_lines(&indexed, |_, id| {
            occurrences
                .get(id)
                .is_some_and(|hint| hint.detail.placement == "inline")
        });
        // Only the resource ordinal is persisted. Run the same sanitizer on
        // the original normalized markup, never on already sanitized HTML.
        chapter.html = if occurrences
            .iter()
            .enumerate()
            .any(|(id, hint)| hint.image.is_some_and(|i| i != id))
        {
            image_markup(
                &normalized,
                occurrences.iter().map(|hint| hint.image).collect(),
            )
        } else {
            indexed
        };
        chapter.lines = segments.lines.into_iter().map(|l| l.0).collect();
        let mut bound = Vec::new();
        for mut slot in segments.slots {
            let id = slot.image;
            let Some(hint) = occurrences.get_mut(id) else {
                continue;
            };
            let Some(image) = hint.image else { continue };
            slot.image = image;
            if readable.contains_key(&image) && !hint.bound {
                hint.bound = true;
                bound.push((id, slot, (hint.detail, hint.alt.to_owned())));
            } else {
                // A bad declared raster can still reserve a legacy paragraph.
                // Keep it for reflow, but never offer it as a note source.
                chapter.slots.push((slot, hint.detail, String::new()));
            }
        }
        bound.sort_unstable_by_key(|(id, _, _)| *id);
        let (note_slots, hints) = bound
            .into_iter()
            .map(|(_, slot, hint)| (slot, hint))
            .unzip();
        let skipped = occurrences
            .into_iter()
            .filter(|hint| !hint.bound)
            .map(|hint| hint.source)
            .collect();
        Self {
            chapter,
            note_slots,
            hints,
            skipped,
        }
    }

    // references() indexes every img/image. Mask only skipped nodes and
    // non-reading text, keeping byte positions stable for destination lookup
    // when resolve() reopens the original XML. Missing icons become points.
    fn reading_source(&self, body: Node) -> Option<String> {
        let mut spans = self.skipped.clone();
        spans.extend(
            body.descendants()
                .filter(|n| {
                    synthetic_icon(*n)
                        || n.is_text()
                            && n.ancestors()
                                .any(|a| matches!(a.tag_name().name(), "svg" | "image"))
                })
                .map(|n| n.range()),
        );
        if spans.is_empty() {
            return None;
        }
        let mut xml = body.document().input_text().as_bytes().to_vec();
        for range in spans {
            xml[range].fill(b' ');
        }
        Some(String::from_utf8(xml).expect("XML node ranges are UTF-8 boundaries"))
    }

    fn finish(mut self) -> Chapter {
        self.chapter.slots.extend(
            self.note_slots
                .into_iter()
                .zip(self.hints)
                .map(|(slot, (detail, alt))| (slot, detail, alt)),
        );
        self.chapter
            .slots
            .sort_unstable_by_key(|(slot, _, _)| slot.occurrence);
        self.chapter
    }
}

// A stored HTML digest cannot authenticate the original image order or CSS.
fn original_illustrated_source(p: &Partition, book: &str, file: &mut File) -> Result<bool> {
    let identity: Option<String> =
        p.db.query_row(
            "SELECT stable_identity FROM local_books WHERE id=? AND status!='taken_down'",
            [book],
            |row| row.get(0),
        )
        .optional()?;
    let Some(identity) = identity else {
        return Ok(false);
    };
    file.rewind()?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 65536];
    let mut size = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        ensure!(size <= MAX);
        hash.update(&buf[..n]);
    }
    file.rewind()?;
    Ok(identity == format!("sha256:{:x}:{size}", hash.finalize()))
}

/// Recover missing image sources without replacing edited text.
pub fn repair_epub_images(p: &Partition, book: &str, file: &mut File) -> Result<()> {
    ensure!(p.scope == "device" && file.metadata()?.len() <= MAX);
    let stamp = file.metadata()?.modified().ok();
    let tx = p.db.unchecked_transaction()?;
    let rows = tx
        .prepare(
            "SELECT s.id,s.href,s.ordinal,s.content_digest FROM spine_items s
             JOIN local_books b ON b.id=s.book_id
             WHERE b.id=?1 AND b.status!='taken_down' AND s.kind='chapter'
               AND (instr(lower(coalesce(s.html,ps_inflate(s.html_blob))),'<img')>0
                 OR instr(lower(coalesce(s.html,ps_inflate(s.html_blob))),'<image')>0)
               AND (instr(coalesce(s.html,ps_inflate(s.html_blob)),'psimg:')=0
                 OR NOT EXISTS(SELECT 1 FROM spine_image_slots x WHERE x.spine_id=s.id)
                 OR EXISTS(SELECT 1 FROM spine_images i WHERE i.spine_id=s.id AND NOT EXISTS(
                    SELECT 1 FROM spine_image_slots x WHERE x.spine_id=s.id AND x.image_ordinal=i.ordinal))
                 OR EXISTS(SELECT 1 FROM spine_image_slots x WHERE x.spine_id=s.id
                    AND (x.classifier_version<?2 OR (
                         (x.kind IN ('glyph','inline','note-icon') OR
                          (x.kind='formula' AND coalesce(x.placement,'inline')<>'block')) AND
                         (typeof(x.offset_utf16)<>'integer' OR x.offset_utf16<0)))))",
        )?
        .query_map(params![book, images::CLASSIFIER_VERSION], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, usize>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.is_empty() {
        return Ok(());
    }
    let original = original_illustrated_source(p, book, file)?;
    let mut z = ZipArchive::new(&mut *file).context("import_corrupt_archive")?;
    let names = checked_names(&mut z)?;
    let entries = Entries::new(names.iter().map(String::as_str))?;
    // Use the package that actually describes the stored chapters. An
    // earlier, well-formed but empty rootfile may have been skipped at import.
    let chapters: HashSet<_> = rows.iter().map(|row| row.1.as_str()).collect();
    let (mut rasters, manifest, fixed_paths, mut image_styles) =
        package_paths(&mut z, &entries, &names)
            .into_iter()
            .find_map(|opf| {
                let bytes = read(&mut z, opf).ok()?;
                let raw = decode_markup(&bytes);
                let doc = Document::parse(&raw).ok()?;
                if !doc.root_element().has_tag_name("package") {
                    return None;
                }
                // Match the first resolvable item per non-empty id, as in parse_package.
                let mut ids = HashMap::new();
                let items: HashSet<_> = doc
                    .descendants()
                    .filter(|n| n.has_tag_name("item"))
                    .filter_map(|n| {
                        let id = n.attribute("id")?;
                        let path = entries.resolve(opf, n.attribute("href")?)?;
                        if id.is_empty() || ids.contains_key(id) {
                            return None;
                        }
                        ids.insert(id, path);
                        Some(path)
                    })
                    .collect();
                if items.is_disjoint(&chapters) {
                    return None;
                }
                let fixed = doc.descendants().any(|n| {
                    n.has_tag_name("meta")
                        && n.attribute("property") == Some("rendition:layout")
                        && value(n) == "pre-paginated"
                });
                let fixed_paths: HashSet<_> = doc
                    .descendants()
                    .filter(|n| n.has_tag_name("itemref"))
                    .filter_map(|n| {
                        let layout = n.attribute("properties").unwrap_or_default();
                        let path = *ids.get(n.attribute("idref")?)?;
                        (layout.contains("layout-pre-paginated")
                            || fixed && !layout.contains("layout-reflowable"))
                        .then_some(path)
                    })
                    .collect();
                Some((
                    Rasters::from_manifest(&doc, &entries, opf),
                    items,
                    fixed_paths,
                    ImageStyles::new(&doc, opf, &entries),
                ))
            })
            .unwrap_or_default();
    let mut total = 0;
    let mut repaired_any = false;
    let mut text_changed_any = false;
    for (spine, key, ordinal, digest) in rows {
        let bytes = read(&mut z, &key)?;
        total += bytes.len() as u64;
        ensure!(total <= MAX);
        let raw = page_xml(bytes)?;
        let mut repaired = String::new();
        let x = parse_page(&raw, &mut repaired)?;
        let raw = x.input_text();
        let body = x
            .descendants()
            .find(|n| n.has_tag_name("body"))
            .unwrap_or(x.root_element());
        let fragment = &raw[body.range()];
        let stored_digest = digest != Some(format!("{:x}", Sha256::digest(fragment)));
        if stored_digest {
            if !original {
                continue;
            }
            let stored: String = tx.query_row(
                "SELECT coalesce(html,ps_inflate(html_blob)) FROM spine_items WHERE id=?",
                [&spine],
                |row| row.get(0),
            )?;
            if digest != Some(format!("{:x}", Sha256::digest(stored))) {
                continue;
            }
        }
        let (paths, refs) = image_sources(
            &key,
            body,
            &entries,
            &mut z,
            &mut rasters,
            (stored_digest || manifest.contains(key.as_str())).then_some(&manifest),
        );
        if paths.is_empty() {
            continue;
        }
        let rules = image_styles.load(body, &key, &entries, &mut z);
        let chapter = SegmentedChapter::extract(
            body,
            fixed_paths.contains(key.as_str()),
            paths,
            refs,
            &mut z,
            &mut rasters,
            rules,
        )
        .finish();
        if chapter.images.is_empty() {
            continue;
        }
        // A repair must not move any stored text coordinates. Only the
        // transactional upgrade has authority to remap marks and bookmarks.
        let stored = ps_db::content::read_chapter_content(&tx, &spine)?;
        if (stored_digest || !stored.paragraphs.is_empty()) && stored.paragraphs != chapter.lines {
            continue;
        }
        if stored_digest && stored.html.as_deref() != Some(chapter.html.as_str()) {
            if stored
                .html
                .as_deref()
                .is_some_and(|html| html.contains("psimg:"))
            {
                // A bound chapter with different HTML may contain user edits.
                continue;
            }
            // Authenticate the sparse resource ordinals as well as the source.
            // An orphaned binding at the wrong ordinal must not authorize repair.
            let bindings = tx
                .prepare("SELECT ordinal,href FROM spine_images WHERE spine_id=? ORDER BY ordinal")?
                .query_map([&spine], |row| {
                    Ok((row.get::<_, usize>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if !bindings
                .iter()
                .map(|(i, path)| (*i, path.as_str()))
                .eq(chapter
                    .images
                    .iter()
                    .map(|(i, path, _)| (*i, path.as_str())))
            {
                continue;
            }
        }
        let text_changed = stored.paragraphs != chapter.lines;
        if text_changed || stored.html.as_deref() != Some(chapter.html.as_str()) {
            ps_db::content::write_chapter_content(
                &tx,
                &spine,
                &chapter.lines,
                Some(&chapter.html),
            )?;
            tx.execute(
                "UPDATE spine_items SET content_digest=? WHERE id=?",
                params![format!("{:x}", Sha256::digest(&chapter.html)), spine],
            )?;
        }
        if text_changed {
            ps_db::index_chapter(&tx, book, ordinal, &chapter.lines)?;
            text_changed_any = true;
        }
        chapter.bind(&Sink::new(&tx, book)?, &spine)?;
        repaired_any = true;
    }
    drop(z);
    if original && repaired_any {
        let sink = Sink::new(&tx, book)?;
        let parsed = prepare(file, false, Some(&sink))?;
        if !parsed.semantic_complete {
            // Do not publish a partial set of slots or lose old annotations.
            return Ok(());
        }
        parsed.refresh_after_image_repair(&sink, text_changed_any)?;
    } else if repaired_any {
        let generation = tx.query_row(
            "SELECT semantic_generation FROM local_books WHERE id=?",
            [book],
            |r| r.get(0),
        )?;
        bind_image_refs(&tx, book, generation)?;
    }
    ensure!(
        file.metadata()?.modified().ok() == stamp,
        "source changed during repair"
    );
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod image_pipeline_tests {
    use super::*;
    use std::io::Write;
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn fixture(path: &Path, body: &str, css: &str) -> Result<()> {
        fixture_with_width(path, body, css, 512)
    }

    fn fixture_with_width(path: &Path, body: &str, css: &str, width: u32) -> Result<()> {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(width, 512).write_to(&mut png, image::ImageFormat::Png)?;
        let mut zip = ZipWriter::new(File::create(path)?);
        let page =
            format!("<html><head><link rel='stylesheet' href='book.css'/></head>{body}</html>");
        for (name, bytes) in [
            (
                "book.opf",
                b"<package><manifest>
                <item id='p' href='p.xhtml' media-type='application/xhtml+xml'/>
                <item id='i' href='art.png' media-type='image/png'/>
                <item id='bad' href='bad.png' media-type='image/png'/>
                <item id='css' href='book.css' media-type='text/css'/>
                </manifest><spine><itemref idref='p'/></spine></package>"
                    .as_slice(),
            ),
            ("p.xhtml", page.as_bytes()),
            ("book.css", css.as_bytes()),
            ("art.png", png.get_ref().as_slice()),
            ("bad.png", b"invalid".as_slice()),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            zip.write_all(bytes)?;
        }
        zip.finish()?;
        Ok(())
    }

    #[test]
    fn wide_plates_next_to_note_numbers_keep_their_block_slots() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("plates.epub");
        fixture_with_width(
            &path,
            "<body><h2>第一章</h2><p><img src='art.png'/>[1]</p>\
             <p><sup><a role='doc-noteref' href='#fn1'>注一</a></sup><img src='art.png'/></p>\
             <p>图说<br/><img src='art.png'/><br/>下文</p>\
             <aside role='doc-footnote' id='fn1'>原注</aside></body>",
            "",
            1536,
        )?;
        let prepared = prepare(&mut File::open(path)?, false, None)?;
        let ch = &prepared.chapters[0];
        assert_eq!(ch.slots.len(), 3);
        for (slot, detail, _) in &ch.slots {
            assert_eq!(
                (
                    detail.kind,
                    detail.placement,
                    detail.action,
                    slot.offset_utf16
                ),
                ("illustration", "block", "zoom", None)
            );
        }
        assert!(ch.lines.iter().any(|s| s == "[1]"));
        assert!(ch.notes.iter().any(|note| note.paragraph > 0));
        Ok(())
    }

    #[test]
    fn nested_definition_paragraphs_are_preserved_without_supplying_body_context() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("definition.epub");
        fixture(
            &path,
            "<body><aside role='doc-footnote' id='fn1'><h3>注释</h3>\
             <div><p>第一段</p><p>注中<img src='art.png'/>插图</p></div></aside>\
             <h1>第一章</h1><p>甲<img src='art.png'/>乙<a role='doc-noteref' href='#fn1'>[1]</a></p></body>",
            "",
        )?;
        let prepared = prepare(&mut File::open(path)?, false, None)?;
        let ch = &prepared.chapters[0];
        assert_eq!(ch.title, "第一章");
        let heading = ch.title_meta["headingParagraphIndex"].as_u64().unwrap() as usize;
        assert_eq!(ch.lines[heading], "第一章");
        assert!(ch.lines.iter().any(|s| s == "第一段"));
        assert_eq!(ch.slots[0].1.placement, "block");
        assert_eq!(ch.slots[1].0.offset_utf16, Some(1));
        assert_eq!(ch.lines.last().unwrap(), "甲乙[1]");
        assert!(
            ch.notes
                .iter()
                .any(|n| n.paragraph > heading && n.start == 2)
        );
        Ok(())
    }

    #[test]
    fn a_damaged_spine_item_does_not_suppress_its_neighbors_notes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("partial.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        for (name, xml) in [
            (
                "book.opf",
                "<package><manifest>
                <item id='a' href='a.xhtml'/><item id='b' href='b.xhtml'/>
                <item id='c' href='c.xhtml'/><item id='d' href='d.xhtml'/>
                </manifest><spine><itemref idref='a'/><itemref idref='b'/>
                <itemref idref='c'/><itemref idref='d'/></spine></package>",
            ),
            (
                "a.xhtml",
                "<body><p>甲<a role='doc-noteref' href='#fn1'>[1]</a></p><aside id='fn1'>甲注</aside></body>",
            ),
            ("b.xhtml", "<body><p>保留<![CDATA[不对齐]]>本章</p></body>"),
            ("c.xhtml", "<!-- broken"),
            (
                "d.xhtml",
                "<body><p>𠮷乙<a role='doc-noteref' href='#fn1'>[1]</a></p><aside id='fn1'>乙注</aside></body>",
            ),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            zip.write_all(xml.as_bytes())?;
        }
        zip.finish()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let book = import(&mut p, &path, Mode::Link)?;
        let mut query = p.db.prepare(
            "SELECT s.href,l.start_utf16,d.body_text FROM epub_links l
             JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
             JOIN spine_items s ON s.id=l.spine_id AND s.ordinal=l.chapter_index
             JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
              AND d.definition_id=l.definition_id
             WHERE l.book_id=? AND l.channel='annotation' AND b.semantic_version>=1
               AND b.semantic_generation>0 ORDER BY s.ordinal",
        )?;
        let rows = query
            .query_map([&book], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, usize>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            [
                ("a.xhtml".into(), 1, "甲注".into()),
                ("d.xhtml".into(), 3, "乙注".into())
            ]
        );
        let middle = ps_db::content::read_chapter_content(&p.db, &format!("{book}-1"))?;
        assert!(middle.paragraphs[0].starts_with("保留"));
        Ok(())
    }

    #[test]
    fn cascade_constrains_svg_viewport_before_normalization() -> Result<()> {
        let doc = Document::parse(
            "<body><section class='note'><svg width='512' height='512' style='max-height:12pt'
            aria-label='reference'><image href='art.png' width='512' height='512'/></svg></section></body>"
        )?;
        let node = doc.descendants().find(|n| is_image(*n)).unwrap();
        let mut rules = ImageRules::default();
        rules.parse(
            ".note > svg {display:inline-block;max-width:1em;vertical-align:middle}
                     svg {max-width:20em;max-height:320px} .other svg {display:block}",
        );
        rules.rules.sort_by_key(|rule| rule.specificity);
        let evidence = ImageEvidence::capture(node, &mut rules);
        assert_eq!(evidence.size("width", "max-width"), Some(1.));
        assert_eq!(evidence.size("height", "max-height"), Some(1.));
        assert_eq!(evidence.field("vertical-align"), Some("middle"));
        assert_eq!(evidence.field("display"), Some("inline-block"));
        assert_eq!(evidence.alt, "reference");
        assert_eq!(length_em("100%"), None);
        assert_eq!(length_em("-1em"), None);
        Ok(())
    }

    #[test]
    fn missing_and_broken_images_do_not_steal_later_references() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = dir.path().join("sparse.epub");
        fixture(
            &path,
            "<body><p>𠮷<img/><img src='missing.png'/>\
            <a role='doc-noteref' href='#fn1'><img src='bad.png'/></a>甲\
            <a role='doc-noteref' href='#fn2'><img src='art.png'/></a>乙</p>\
            <aside id='fn1'>one</aside><aside id='fn2'>two</aside></body>",
            "",
        )?;
        let book = import(&mut p, &path, Mode::Link)?;
        let lines = ps_db::content::read_chapter_content(&p.db, &format!("{book}-0"))?.paragraphs;
        assert_eq!(lines[0], "𠮷甲乙");
        let missing: (String, Option<usize>, usize) = p.db.query_row(
            "SELECT source_kind,image_occurrence,start_utf16 FROM epub_links WHERE target_fragment='fn1'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        assert_eq!(missing, ("point".into(), None, 2));
        let linked: (usize, usize, usize, String) = p.db.query_row(
            "SELECT l.start_utf16,x.offset_utf16,x.image_ordinal,x.kind FROM epub_links l
             JOIN spine_image_slots x ON l.spine_id=x.spine_id AND l.image_occurrence=x.occurrence
             WHERE l.target_fragment='fn2' AND l.source_kind='image' AND l.end_utf16 IS NULL",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;
        assert_eq!(linked, (3, 3, 1, "note-icon".into()));
        Ok(())
    }

    #[test]
    fn svg_note_uses_viewport_css_and_accessible_name_without_consuming_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("svg.epub");
        fixture(
            &path,
            "<body><section class='notes-in-text'><p>※𠮷\
            <a role='doc-noteref' href='#fn1'><svg width='512' height='512' viewBox='0 0 512 512'>\
            <title>note label</title><image href='art.png' width='512' height='512'/></svg>\
            <span data-ps-note-icon='1'>※</span></a>※乙</p></section><aside id='fn1'>note</aside></body>",
            ".notes-in-text svg {display:inline-block;max-width:1em;height:16px;vertical-align:middle}",
        )?;
        let prepared = prepare(&mut File::open(&path)?, false, None)?;
        assert!(prepared.semantic_complete);
        let ch = &prepared.chapters[0];
        assert_eq!(ch.lines[0], "※𠮷※乙");
        let (slot, detail, alt) = &ch.slots[0];
        assert_eq!(
            (detail.kind, alt.as_str(), slot.offset_utf16),
            ("note-icon", "note label", Some(3))
        );
        assert!(
            ch.notes
                .iter()
                .any(|n| n.point && n.image == Some(slot.occurrence) && n.start == 3)
        );
        assert!(!ch.html.contains("<svg"));
        Ok(())
    }

    #[test]
    fn repeated_raster_has_independent_inline_block_and_figure_slots() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("mixed.epub");
        fixture(
            &path,
            "<body><section class='story'><p>A<img src='art.png'/>B</p>\
            <p><img class='small' src='art.png'/></p>\
            <p>C<img class='plate' src='art.png'/>D</p>\
            <figure><img src='art.png'/></figure></section></body>",
            "img.small {height:512px} .story p > img.small {height:1em;vertical-align:baseline} \
             .story img.plate {display:block}",
        )?;
        let prepared = prepare(&mut File::open(&path)?, false, None)?;
        let ch = &prepared.chapters[0];
        assert_eq!(ch.images.len(), 1);
        assert_eq!(ch.lines[0], "AB");
        assert_eq!(ch.html.matches("psimg:0").count(), 4);
        assert_eq!(
            ch.slots
                .iter()
                .map(|(s, k, _)| (s.image, k.kind, s.offset_utf16))
                .collect::<Vec<_>>(),
            [
                (0, "inline", Some(1)),
                (0, "inline", Some(0)),
                (0, "illustration", None),
                (0, "illustration", None)
            ]
        );
        Ok(())
    }

    #[test]
    fn raw_and_stripped_repairs_restore_inline_slots_but_never_replace_edited_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = dir.path().join("repair.epub");
        let body = "<body><p>𠮷<a role='doc-noteref' href='#fn1'><img src='art.png'/></a>乙</p>\
            <figure><img src='art.png'/></figure><aside id='fn1'>note</aside></body>";
        fixture(&path, body, "")?;
        let book = import(&mut p, &path, Mode::Link)?;
        let spine = format!("{book}-0");
        let original = ps_db::content::read_chapter_content(&p.db, &spine)?;
        let html = original.html.as_deref().unwrap();
        let stripped = ps_reader_host::sanitize_images(html, |_| None);
        for raw in [true, false] {
            p.db.execute("DELETE FROM spine_image_slots WHERE spine_id=?", [&spine])?;
            if raw {
                p.db.execute("DELETE FROM spine_images WHERE spine_id=?", [&spine])?;
            }
            let tx = p.db.unchecked_transaction()?;
            ps_db::content::write_chapter_content(
                &tx,
                &spine,
                &original.paragraphs,
                Some(&stripped),
            )?;
            tx.commit()?;
            let digest = Sha256::digest(if raw { body } else { &stripped });
            p.db.execute(
                "UPDATE spine_items SET content_digest=? WHERE id=?",
                params![format!("{digest:x}"), spine],
            )?;
            repair_epub_images(&p, &book, &mut File::open(&path)?)?;
            let restored = ps_db::content::read_chapter_content(&p.db, &spine)?;
            assert_eq!(restored.paragraphs, original.paragraphs);
            assert_eq!(restored.html.as_deref(), Some(html));
            assert!(p.db.query_row(
                "SELECT count(*)=2 AND min(classifier_version)=?2 AND max(classifier_version)=?2 AND count(semantic)=2
                 AND count(placement)=2 AND count(action)=2 AND count(confidence)=2
                 AND count(size_source)=2 AND sum(kind='note-icon' AND offset_utf16=2)=1
                 AND sum(kind='illustration' AND offset_utf16 IS NULL)=1 FROM spine_image_slots WHERE spine_id=?1",
                params![spine, EPUB_CLASSIFIER_VERSION], |r| r.get::<_, bool>(0))?);
        }
        let tx = p.db.unchecked_transaction()?;
        ps_db::content::write_chapter_content(
            &tx,
            &spine,
            &["edited".to_owned()],
            Some(&stripped),
        )?;
        tx.commit()?;
        p.db.execute(
            "UPDATE spine_items SET content_digest=? WHERE id=?",
            params![format!("{:x}", Sha256::digest(body)), spine],
        )?;
        repair_epub_images(&p, &book, &mut File::open(&path)?)?;
        assert_eq!(
            ps_db::content::read_chapter_content(&p.db, &spine)?.paragraphs,
            ["edited"]
        );
        Ok(())
    }
}
