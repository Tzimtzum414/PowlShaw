mod chapter;
pub(super) mod text;
use super::*;
use roxmltree::Document;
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
                out.push_str("<img src=\"");
                escape(&mut out, src);
                out.push('"');
                for attr in [
                    "alt",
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
        // Unwrap SVG and vendor-specific prefixed elements. Keep the ordinary
        // HTML structure, including inline links for note alignment.
        if tag != "svg"
            && tag.starts_with(|c: char| c.is_ascii_alphabetic())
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

fn image_links<'a>(body: roxmltree::Node<'a, '_>) -> impl Iterator<Item = &'a str> {
    body.descendants()
        .filter_map(|node| match node.tag_name().name() {
            "img" => node.attribute("src"),
            "image" => node
                .attribute("href")
                .or_else(|| node.attribute(("http://www.w3.org/1999/xlink", "href"))),
            _ => None,
        })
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
            && !n
                .ancestors()
                .any(|a| a.has_tag_name("script") || a.has_tag_name("style"))
    })
}

mod upgrade;
pub use upgrade::{upgrade_epub, upgrade_epub_prioritized};

#[derive(Default)]
struct Chapter {
    key: String,
    title: String,
    title_meta: serde_json::Value,
    html: String,
    lines: Vec<String>,
    comic: bool,
    size: Option<(u32, u32)>,
    images: Vec<(usize, String, Option<images::Raster>)>,
    slots: Vec<(ps_reader_host::ImageSlot, &'static str, String)>,
    presentation: Option<String>,
    notes: Vec<epub_notes::Resolved>,
}
impl Chapter {
    fn page(key: &str, title: &str) -> Self {
        Self {
            key: key.into(),
            title: title.into(),

            comic: true,
            ..Default::default()
        }
    }
    fn bind(&self, sink: &Sink, spine: &str) -> Result<()> {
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
        for (slot, kind, alt) in &self.slots {
            db.prepare_cached("INSERT INTO spine_image_slots(spine_id,occurrence,image_ordinal,paragraph_index,offset_utf16,kind,alt)
                SELECT ?1,?2,?3,?4,?5,?6,?7 WHERE EXISTS(SELECT 1 FROM spine_images WHERE spine_id=?1 AND ordinal=?3)")?
              .execute(params![spine,slot.occurrence,slot.image,slot.paragraph,slot.offset_utf16,kind,alt])?;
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
            "UPDATE spine_items SET title=?,title_meta_json=? WHERE id=?",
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
                 SELECT id,'inline3:'||content_digest,?2 FROM spine_items WHERE id=?1",
                params![spine, data],
            )?;
        }
        Ok(())
    }
}
pub(super) struct Prepared {
    meta: Meta,
    chapters: Vec<Chapter>,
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
        if self.semantic_complete {
            self.refresh_notes(sink)?;
        }
        Ok(self.meta)
    }
    pub(super) fn refresh_notes(&self, sink: &Sink) -> Result<()> {
        ensure!(
            self.semantic_complete && !sink.db.is_autocommit(),
            "incomplete EPUB semantics"
        );
        let book = sink.id;
        let generation: i64 = sink.db.query_row(
            "SELECT semantic_generation+1 FROM local_books WHERE id=? AND status!='taken_down'",
            [book],
            |r| r.get(0),
        )?;
        let mut seen = HashMap::new();
        let count: usize = sink.db.query_row(
            "SELECT count(*) FROM spine_items WHERE book_id=?",
            [book],
            |r| r.get(0),
        )?;
        ensure!(count == self.chapters.len(), "EPUB spine changed");
        for (chapter, ch) in self.chapters.iter().enumerate() {
            let spine: String = sink.db.query_row(
                "SELECT id FROM spine_items WHERE book_id=? AND ordinal=? AND href=?",
                params![book, chapter, ch.key],
                |r| r.get(0),
            )?;
            for (ordinal, note) in ch.notes.iter().enumerate() {
                note.insert(sink, &spine, generation, ordinal, &mut seen)?;
            }
        }
        sink.db.execute(
            "UPDATE local_books SET semantic_version=1,semantic_generation=? WHERE id=?",
            params![generation, book],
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
        Ok(())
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
    let spine = doc.descendants().find(|n| n.has_tag_name("spine"));
    let toc_item = doc
        .descendants()
        .find(|n| {
            n.has_tag_name("item")
                && n.attribute("properties")
                    .unwrap_or_default()
                    .split_whitespace()
                    .any(|s| s == "nav")
        })
        .and_then(|n| n.attribute("id"));
    let ncx_item = spine.and_then(|n| n.attribute("toc")).or_else(|| {
        doc.descendants()
            .find(|n| n.attribute("media-type") == Some("application/x-dtbncx+xml"))
            .and_then(|n| n.attribute("id"))
    });
    // 目录损坏不影响读正文，章名退回正文标题。
    let toc = [toc_item, ncx_item]
        .into_iter()
        .flatten()
        .filter_map(|id| items.get(id))
        .find_map(|path| {
            let raw = text::xml(read(z, path).ok()?).ok()?;
            let toc = chapter::toc(&Document::parse(&raw).ok()?, &|link| {
                entries.resolve(path, link).map(str::to_owned)
            });
            (!toc.is_empty()).then_some(toc)
        })
        .unwrap_or_default();
    let mut seen = HashSet::new();
    let mut titles: HashSet<String> = HashSet::new();
    let mut notes = epub_notes::Notes::default();
    let mut publisher = publisher_layout::Publisher::new(doc, opf, entries);
    let mut ordinals = Vec::new();
    let mut has_styles = false;
    let mut incomplete = false;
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
                    let mut page = Chapter::page(key, key);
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
            let raw = page_xml(bytes)?;
            let mut repaired = String::new();
            let Ok(x) = parse_page(&raw, &mut repaired) else {
                continue;
            };
            let body = x
                .descendants()
                .find(|n| n.has_tag_name("body"))
                .unwrap_or(x.root_element());
            let links = epub_notes::references(body, key, entries, &documents);
            let layout = n.attribute("properties").unwrap_or_default();
            let fixed = layout.contains("layout-pre-paginated")
                || meta.fixed && !layout.contains("layout-reflowable");
            let (paths, refs) = image_sources(key, body, entries, z, &mut rasters, Some(&manifest));
            let html = clean_chapter(&x.input_text()[body.range()], body, refs.clone());
            let mut info = HashMap::new();
            for (i, name) in paths.iter().enumerate() {
                if rasters.readable(z, name)
                    && let Ok(bytes) = read(z, name)
                    && let Ok(meta) = images::Raster::inspect(&bytes)
                {
                    info.insert(i, meta);
                }
            }
            let mut hints = HashMap::<usize, Vec<(&str, &str)>>::new();
            for node in body
                .descendants()
                .filter(|n| matches!(n.tag_name().name(), "img" | "image"))
            {
                if let Some(i) = image_links(node).next().and_then(|src| refs.get(src))
                    && let Some(raster) = info.get(i)
                {
                    hints.entry(*i).or_default().push((
                        images::classify(node, raster, fixed),
                        node.attribute("alt").unwrap_or(""),
                    ));
                }
            }
            let mut kinds = Vec::new();
            let mut seen_images = HashMap::<usize, usize>::new();
            let segments = ps_reader_host::classified_lines(&html, |_, i| {
                let occurrence = seen_images.entry(i).or_default();
                let hint = hints
                    .get(&i)
                    .and_then(|h| h.get(*occurrence))
                    .copied()
                    .unwrap_or(("illustration", ""));
                *occurrence += 1;
                kinds.push(hint);
                matches!(hint.0, "glyph" | "inline" | "formula")
            });

            candidates.extend(image_links(body).filter_map(|src| entries.resolve(key, src)));
            let has_image = !info.is_empty();
            let lines = segments.lines.into_iter().map(|l| l.0).collect::<Vec<_>>();
            let own_title = x
                .descendants()
                .find(|n| {
                    n.has_tag_name("title") && n.parent().is_some_and(|p| p.has_tag_name("head"))
                })
                .map(value)
                .filter(|t| !t.is_empty() && titles.insert(t.clone()));
            let title_meta = chapter::metadata(
                body,
                &lines,
                toc.get(key)
                    .and_then(|entries| chapter::title_from_toc(&x, entries)),
                own_title,
                key,
                chapters.len(),
                fixed,
            );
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
                    chapters.push(Chapter::page(name, &title));
                }
                continue;
            }
            let mut lines = lines;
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
                lines = ps_db::content::read_chapter_content(sink.db, &spine)?.paragraphs;
                index
            } else {
                chapters.len()
            };
            ordinals.push(ordinal);
            if n.attribute("idref").is_some_and(|id| Some(id) == toc_item) {
                notes.mark_toc(ordinal);
            }
            notes.collect(ordinal, body, links, &lines, &segments.slots, &title);
            // Empty paragraphs are a successful extraction. A skipped chapter
            // (alignment or resource budget) is explicitly unavailable.
            let data = match publisher.chapter(z, entries, body, key, &lines, fixed) {
                Some((data, styled)) => {
                    has_styles |= styled;
                    data
                }
                None => {
                    incomplete = true;
                    r#"{"unavailable":true}"#.into()
                }
            };
            let images = paths
                .into_iter()
                .enumerate()
                .filter(|(_, name)| rasters.readable(z, name))
                .map(|(i, name)| (i, name.into(), info.remove(&i)))
                .collect();
            let slots = segments
                .slots
                .into_iter()
                .zip(kinds)
                .map(|(s, (kind, alt))| (s, kind, alt.to_owned()))
                .collect();
            chapters.push(Chapter {
                key: key.into(),
                title,
                title_meta,
                html,
                lines,
                images,
                slots,
                presentation: Some(data),
                ..Default::default()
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
        semantic_complete,
        meta,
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

    ensure!(
        file.metadata()?.len() == size && file.metadata()?.modified().ok() == stamp,
        "source changed during extraction"
    );
    tx.commit()?;
    Ok(())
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
        // Import and stripped-markup repair reserve the same slots, even for a
        // broken optional raster. Legacy raw-body repair only adds verified images.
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

fn clean_chapter(
    fragment: &str,
    body: roxmltree::Node<'_, '_>,
    refs: HashMap<String, usize>,
) -> String {
    let normalized = normalize_image_wrappers(fragment, body, &refs);
    ps_reader_host::sanitize_images(&normalized, move |src| {
        refs.get(src).map(|i| format!("psimg:{i}"))
    })
}

fn normalize_image_wrappers<'a>(
    fragment: &'a str,
    body: roxmltree::Node<'_, '_>,
    refs: &HashMap<String, usize>,
) -> Cow<'a, str> {
    if refs.is_empty() {
        return Cow::Borrowed(fragment);
    }
    let base = body.range().start;
    let mut normalized = String::new();
    let mut cursor = 0;
    // Replace the entire SVG once, in document order. An HTML img left
    // inside the SVG namespace may be discarded by the sanitizer.
    for node in body
        .descendants()
        .filter(|n| n.has_tag_name("svg") || n.has_tag_name("image"))
    {
        let range = node.range();
        let start = range.start - base;
        if start < cursor {
            continue;
        }
        normalized.push_str(&fragment[cursor..start]);
        for src in image_links(node).filter(|src| refs.contains_key(*src)) {
            let escaped = src
                .replace('&', "&amp;")
                .replace('"', "&quot;")
                .replace('<', "&lt;");
            normalized.push_str("<img src=\"");
            normalized.push_str(&escaped);
            normalized.push_str("\"/>");
        }
        cursor = range.end - base;
    }
    if cursor == 0 {
        return Cow::Borrowed(fragment);
    }
    normalized.push_str(&fragment[cursor..]);
    Cow::Owned(normalized)
}

// Double-sanitized imports hashed the stripped HTML, which cannot authenticate
// image order. Check the entire source once, only for books with orphaned bindings.
fn original_illustrated_source(p: &Partition, book: &str, file: &mut File) -> Result<bool> {
    let identity: Option<String> =
        p.db.query_row(
            "SELECT stable_identity FROM local_books b WHERE b.id=? AND b.status!='taken_down'
         AND EXISTS (SELECT 1 FROM spine_items s WHERE s.book_id=b.id
           AND instr(coalesce(s.html,ps_inflate(s.html_blob)),'<img')>0 AND instr(coalesce(s.html,ps_inflate(s.html_blob)),'psimg:')=0
           AND EXISTS (SELECT 1 FROM spine_images i WHERE i.spine_id=s.id))",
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
    let original = original_illustrated_source(p, book, file)?;
    let mut z = ZipArchive::new(&mut *file).context("import_corrupt_archive")?;
    let names = checked_names(&mut z)?;
    let entries = Entries::new(names.iter().map(String::as_str))?;
    let tx = &p.db;
    let rows=tx.prepare("SELECT id,href,ordinal,content_digest FROM spine_items WHERE book_id=? AND (instr(lower(coalesce(html,ps_inflate(html_blob))),'<img')>0 OR instr(lower(coalesce(html,ps_inflate(html_blob))),'<image')>0) AND instr(coalesce(html,ps_inflate(html_blob)),'psimg:')=0")?
        .query_map([book],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,usize>(2)?,r.get::<_,Option<String>>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    // Use the package that actually describes the stored chapters. An
    // earlier, well-formed but empty rootfile may have been skipped at import.
    let chapters: HashSet<_> = rows.iter().map(|row| row.1.as_str()).collect();
    let (mut rasters, manifest) = package_paths(&mut z, &entries, &names)
        .into_iter()
        .find_map(|opf| {
            let bytes = read(&mut z, opf).ok()?;
            let raw = decode_markup(&bytes);
            let doc = Document::parse(&raw).ok()?;
            if !doc.root_element().has_tag_name("package") {
                return None;
            }
            // Match the first resolvable item per non-empty id, as in parse_package.
            let mut ids = HashSet::new();
            let items: HashSet<_> = doc
                .descendants()
                .filter(|n| n.has_tag_name("item"))
                .filter_map(|n| {
                    let id = n.attribute("id")?;
                    let path = entries.resolve(opf, n.attribute("href")?)?;
                    (!id.is_empty() && ids.insert(id)).then_some(path)
                })
                .collect();
            (!items.is_disjoint(&chapters))
                .then(|| (Rasters::from_manifest(&doc, &entries, opf), items))
        })
        .unwrap_or_default();
    let mut total = 0;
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
            stored_digest.then_some(&manifest),
        );
        if paths.is_empty() {
            continue;
        }
        let html = clean_chapter(fragment, body, refs);
        let lines = ps_reader_host::illustrated_lines(&html)
            .into_iter()
            .map(|(text, _)| text)
            .collect::<Vec<_>>();
        if stored_digest {
            // The first pass already recorded the correct slots, index and notes.
            // Restore only the markup when both paragraphs and bindings still agree.
            let bindings = tx
                .prepare("SELECT ordinal,href FROM spine_images WHERE spine_id=? ORDER BY ordinal")?
                .query_map([&spine], |row| {
                    Ok((row.get::<_, usize>(0)?, row.get::<_, String>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if bindings.is_empty() {
                continue;
            }
            // Invalid rasters retain a paragraph slot but have no binding.
            let mut verified = paths
                .iter()
                .copied()
                .enumerate()
                .filter(|&(_, name)| rasters.readable(&mut z, name));
            if bindings
                .iter()
                .all(|(i, path)| verified.next() == Some((*i, path.as_str())))
                && verified.next().is_none()
                && ps_db::content::read_chapter_content(tx, &spine)?.paragraphs == lines
            {
                let tx = p.db.unchecked_transaction()?;
                ps_db::content::write_chapter_content(&tx, &spine, &lines, Some(&html))?;
                tx.execute(
                    "UPDATE spine_items SET content_digest=? WHERE id=?",
                    params![format!("{:x}", Sha256::digest(&html)), spine],
                )?;
                tx.commit()?;
            }
            continue;
        }
        // A v3 import may have skipped a picture or split text runs differently.
        // A repair must never silently move an existing text coordinate.
        let stored = ps_db::content::read_chapter_content(tx, &spine)?;
        if !stored.paragraphs.is_empty() && stored.paragraphs != lines {
            continue;
        }
        let mut images = Vec::new();
        for (i, name) in paths.into_iter().enumerate() {
            if let Ok(info) = read(&mut z, name).and_then(|bytes| images::Raster::inspect(&bytes)) {
                images.push((i, name.to_owned(), Some(info)));
            }
        }
        let tx = p.db.unchecked_transaction()?;
        ps_db::content::write_chapter_content(&tx, &spine, &lines, Some(&html))?;
        ps_db::index_chapter(&tx, book, ordinal, &lines)?;
        Chapter {
            images,
            ..Default::default()
        }
        .bind(&Sink::new(&tx, book)?, &spine)?;
        tx.commit()?;
    }
    if original {
        drop(z);
        let parsed = prepare(file, false, Some(&Sink::new(&p.db, book)?))?;
        let tx = p.db.unchecked_transaction()?;
        parsed.refresh_notes(&Sink::new(&tx, book)?)?;
        tx.commit()?;
    }
    Ok(())
}
