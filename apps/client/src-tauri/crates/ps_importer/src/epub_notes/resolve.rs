use super::*;

#[path = "index.rs"]
mod index;

#[derive(Default)]
struct Span {
    paragraph: usize,
    bytes: Range<usize>,
    start_utf16: usize,
}
pub(crate) struct Reference<'z> {
    anchor: Range<usize>,
    doc: &'z str,
    fragment: String,
    source: &'z str,
    source_id: Option<String>,
    explicit: Option<&'static str>,
    navigation: Option<&'static str>,
    sup: bool,
    span: Option<Span>,
    image: Option<usize>,
    regions: Vec<usize>,
}
pub(crate) fn references<'z>(
    body: Node,
    source: &'z str,
    entries: &archive::Entries<'z>,
    documents: &HashSet<&str>,
) -> Vec<Reference<'z>> {
    let mut images = HashMap::new();
    for n in body
        .descendants()
        .filter(|n| matches!(n.tag_name().name(), "image" | "img"))
    {
        if let Some(a) = n.ancestors().find(|a| a.has_tag_name("a")) {
            images.entry(a.id()).or_insert(n.range().start);
        }
    }
    body.descendants()
        .filter(|n| n.has_tag_name("a"))
        .filter_map(|a| {
            if a.ancestors().any(excluded) {
                return None;
            }
            let (doc, fragment) = destination(source, a.attribute("href")?, entries)?;
            if (!documents.contains(doc) && !is_txt(doc))
                || (doc == source
                    && (fragment.is_empty()
                        || a.ancestors().any(|n| identifier(n) == Some(&fragment))))
            {
                return None;
            }
            let explicit = a
                .descendants()
                .chain(a.ancestors())
                .find(|n| noteref(*n))
                .map(|n| kind(n).unwrap_or("footnote"));
            let navigation = a
                .ancestors()
                .find_map(|n| {
                    tokens(n)
                        .find_map(|t| match t {
                            "xref" | "cross-reference" | "cross_reference" | "doc-xref" => {
                                Some("cross_reference")
                            }
                            "chapter-nav" | "chapter_nav" | "chapter-link" => Some("chapter_nav"),
                            "index_reference" | "index-locator" => Some("index_reference"),
                            "page_reference" | "page-ref" | "doc-pagelist" => {
                                Some("page_reference")
                            }
                            _ => None,
                        })
                        .or_else(|| navigation(n))
                })
                .or_else(|| {
                    a.attribute("rel").and_then(|rel| {
                        rel.split_ascii_whitespace()
                            .any(|s| matches!(s, "next" | "prev" | "chapter"))
                            .then_some("chapter_nav")
                    })
                })
                .or_else(|| {
                    a.ancestors()
                        .any(|n| {
                            matches!(n.tag_name().name(), "code" | "pre" | "math")
                                || matches!(role(n), Some("copyright" | "code"))
                        })
                        .then_some("internal_link")
                })
                .or_else(|| reference_id(&fragment).then_some("backlink"));
            let regions = a
                .ancestors()
                .filter(|n| {
                    matches!(
                        n.tag_name().name(),
                        "body"
                            | "div"
                            | "ol"
                            | "ul"
                            | "section"
                            | "nav"
                            | "article"
                            | "table"
                            | "p"
                    )
                })
                .take(16)
                .map(|n| n.range().start)
                .collect();
            Some(Reference {
                anchor: a.range(),
                source,
                source_id: a.ancestors().find_map(identifier).map(str::to_owned),
                explicit,
                navigation,
                doc,
                fragment,
                sup: a
                    .ancestors()
                    .chain(a.descendants())
                    .any(|n| n.has_tag_name("sup")),
                image: images.get(&a.id()).copied(),
                span: None,
                regions,
            })
        })
        .collect()
}
type Position = (usize, usize, usize);
type Chapters<'a> = HashMap<&'a str, (usize, &'a [String])>;

#[derive(Clone, Default)]
struct Preview {
    original: Option<&'static str>,
    printed: Option<String>,
    term: Option<String>,
    image: Option<Picture>,
    candidates: Vec<serde_json::Value>,
    unavailable: bool,
    text_anchor: bool,
    // A repeated fragment may resolve to different nodes for different backlinks.
    occurrence: Option<usize>,
}

#[derive(Clone)]
struct Picture {
    occurrence: usize,
    alt: String,
    caption: String,
}

#[derive(Clone)]
pub(super) struct Definition {
    body: String,
    truncated: bool,
    series: String,
    marker: String,
    preview: Preview,
}
impl Definition {
    pub(super) fn new(text: &str, series: String, marker: String) -> Rc<Self> {
        let text = if text.contains(HEIMU) { HEIMU } else { text };
        let body: String = text.chars().take(MAX_BODY).collect();
        let unavailable = body.trim_matches(invisible).is_empty();
        Rc::new(Self {
            truncated: body.len() < text.len(),
            body,
            series,
            marker,
            preview: Preview {
                unavailable,
                ..Preview::default()
            },
        })
    }
}

#[derive(Clone)]
pub(crate) struct Resolved {
    pub chapter: usize,
    pub(crate) paragraph: usize,
    pub(crate) start: usize,
    pub(super) label: String,
    pub(crate) image: Option<usize>,
    pub(crate) point: bool,
    pub(super) kind: &'static str,
    pub(super) doc: String,
    pub(super) fragment: String,
    pub(super) target: Option<Position>,
    pub(super) definition: Option<Rc<Definition>>,
}
impl Resolved {
    fn preview(&self) -> Option<&Preview> {
        self.definition.as_ref().map(|d| &d.preview)
    }
    pub(super) fn is_image_preview(&self) -> bool {
        self.preview().is_some_and(|p| p.image.is_some())
    }

    fn channel(&self) -> &'static str {
        match self.kind {
            "nav" | "toc" | "chapter_nav" => "navigation",
            _ => "annotation",
        }
    }

    fn preview_kind(&self) -> &'static str {
        match self.preview() {
            Some(p) if p.unavailable => "unavailable",
            Some(p) if p.image.is_some() => "image",
            _ if self.target.is_none() => "auxiliary",
            Some(p) if p.text_anchor => "text",
            _ if self.fragment.is_empty() => "chapter",
            _ => "text",
        }
    }

    fn candidate(&self) -> serde_json::Value {
        use serde_json::json;
        let kind = self.preview_kind();
        let mut value = json!({"type":kind, "documentKey":self.doc});
        if !self.fragment.is_empty() {
            value["fragment"] = json!(self.fragment);
        }
        if let Some((chapter, paragraph, start)) = self.target {
            value["chapterKey"] = json!(self.doc);
            value["chapterIndex"] = json!(chapter);
            if kind == "text" {
                value["paragraphIndex"] = json!(paragraph);
                value["startUtf16"] = json!(start);
            }
        }
        if let Some(def) = &self.definition {
            let p = &def.preview;
            if let Some(image) = &p.image {
                value["occurrence"] = json!(image.occurrence);
                value["alt"] = json!(image.alt);
                value["caption"] = json!(image.caption);
            }
            if let Some(label) = &p.printed {
                value["printedPageLabel"] = json!(label);
            }
            if let Some(term) = &p.term {
                value["searchHint"] = json!(term);
            }
            if def.body.contains(HEIMU) {
                value["hasHeimu"] = json!(true);
            } else if p.unavailable {
                value["previewKind"] = json!("unavailable");
            } else if !def.body.is_empty() {
                value["excerpt"] = json!(def.body.chars().take(320).collect::<String>());
                if p.image.is_none() {
                    value["body"] = json!(def.body);
                    value["truncated"] = json!(def.truncated);
                    value["previewKind"] = json!("definition");
                }
            }
            if !p.unavailable && !def.body.contains(HEIMU) {
                let label = match self.target {
                    Some((chapter, paragraph, start)) if kind == "text" => {
                        format!(
                            "第 {} 章 · 第 {} 段 · 位置 {}",
                            chapter + 1,
                            paragraph + 1,
                            start + 1
                        )
                    }
                    _ if !self.fragment.is_empty() => format!("{}#{}", self.doc, self.fragment),
                    _ => self.doc.clone(),
                };
                value["source"] = match p.occurrence {
                    Some(n) => json!(format!("{label} · 第 {} 处", n + 1)),
                    None => json!(label),
                };
                if p.printed.is_none() {
                    value["label"] = value["source"].clone();
                }
            }
        }
        value
    }

    fn add_candidate(&mut self, other: &Resolved) {
        let Some(preview) = self.preview().filter(|p| p.candidates.len() < 128) else {
            return;
        };
        let next = other.candidate();
        let first = preview.candidates.is_empty().then(|| self.candidate());
        if let Some(def) = self.definition.as_mut() {
            let candidates = &mut Rc::make_mut(def).preview.candidates;
            if let Some(first) = first {
                candidates.push(first);
            }
            if !candidates.contains(&next) {
                candidates.push(next);
            }
        }
    }

    pub fn insert(
        &self,
        sink: &Sink,
        spine: &str,
        generation: i64,
        ordinal: usize,
        seen: &mut HashMap<(String, String), String>,
    ) -> Result<()> {
        let book = sink.id;
        let link = format!("l{}-{ordinal}", self.chapter);
        let channel = self.channel();
        let kind = self.preview_kind();
        let preview = self.preview();
        let printed = preview.and_then(|p| p.printed.as_deref());
        let original = preview.and_then(|p| p.original).unwrap_or(self.kind);
        let image = preview.and_then(|p| p.image.as_ref());
        let occurrence = image.map(|i| i.occurrence);
        let target = self.target.map(|p| p.0);
        let key = target.map(|_| &self.doc);
        let text = self.target.filter(|_| kind == "text");
        let para = text.map(|p| p.1);
        let offset = text.map(|p| p.2);
        let fragment = (!self.fragment.is_empty()).then_some(&self.fragment);
        let end = self.start
            + if self.point {
                0
            } else {
                self.label.encode_utf16().count()
            };
        let source = if self.image.is_some() {
            "image"
        } else if self.point {
            "point"
        } else {
            "text"
        };
        let v5 = sink.db.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('epub_links') WHERE name='target_occurrence')"
        )?.query_row([], |r| r.get::<_, bool>(0))?;
        let candidates = match preview {
            Some(p) if !p.candidates.is_empty() => Some(serde_json::to_string(&p.candidates)?),
            Some(p) if p.unavailable || p.term.is_some() => {
                Some(serde_json::to_string(&[self.candidate()])?)
            }
            _ => None,
        };
        let mut id = None;
        let mut series = None;
        let mut presentation = None;
        if let Some(def) = &self.definition {
            presentation = Some(if self.image.is_some() {
                "icon"
            } else if matches!(self.kind, "glossary" | "index") {
                "term"
            } else if self.label.chars().count() > 12 {
                "phrase"
            } else {
                "marker"
            });
            series = Some(&def.series);
            // A page range and an ordinary link to its first page do not share a preview.
            let identity = if printed.is_some() || def.preview.term.is_some() {
                (self.doc.clone(), format!("\0{link}"))
            } else if let Some(n) = def.preview.occurrence {
                (self.doc.clone(), format!("{}\0{n}", self.fragment))
            } else {
                (self.doc.clone(), self.fragment.clone())
            };
            if !seen.contains_key(&identity) {
                let name = format!("d{}", seen.len());
                sink.db.prepare_cached(
                    "INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,
                        fragment,kind,series_key,normalized_marker,body_text,truncated,
                        target_chapter_key,target_chapter,target_paragraph,target_offset_utf16)
                     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
                )?.execute(params![
                    book, generation, name, self.doc, fragment, self.kind, series, def.marker,
                    if def.preview.unavailable { "" } else { &def.body }, def.truncated, key, target, para, offset
                ])?;
                if v5 {
                    let hidden = def.body.contains(HEIMU)
                        || def.preview.candidates.iter().any(|c| c["hasHeimu"] == true);
                    sink.db.prepare_cached(
                        "UPDATE epub_definitions SET preview_kind=?,printed_page_label=?,
                         image_occurrence=?,image_alt=?,image_caption=?,candidates_json=?,has_heimu=?
                         WHERE book_id=? AND generation=? AND definition_id=?"
                    )?.execute(params![
                        kind, printed, occurrence, image.map(|i| &i.alt), image.map(|i| &i.caption),
                        candidates, hidden, book, generation, name
                    ])?;
                }
                seen.insert(identity.clone(), name);
            }
            id = seen.get(&identity);
        }
        sink.db.prepare_cached(
            "INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,
                ordinal,channel,kind,series_key,definition_id,source_kind,start_utf16,end_utf16,
                image_occurrence,label,presentation,target_document_key,target_fragment,
                target_chapter_key,target_chapter,target_paragraph,target_offset_utf16)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
        )?.execute(params![
            book, generation, link, spine, self.chapter, self.paragraph, ordinal, channel, self.kind,
            series, id, source, self.start, (!self.point).then_some(end), self.image, self.label,
            presentation, self.doc, fragment, key, target, para, offset
        ])?;
        if v5 {
            // Anchors denote points. The preview body may span several paragraphs,
            // so its length cannot be used to invent the end of a target selection.
            sink.db.prepare_cached(
                "UPDATE epub_links SET target_occurrence=?,target_start_utf16=?,target_end_utf16=?,
                 printed_page_label=?,preview_kind=?,source_range_start=?,source_range_end=?,
                 original_kind=?,candidates_json=? WHERE book_id=? AND generation=? AND link_id=?"
            )?.execute(params![
                occurrence, offset, offset, printed, kind, self.start, end, original, candidates,
                book, generation, link
            ])?;
            if let Some(term) = preview.and_then(|p| p.term.as_deref()) {
                index::insert_entry(sink, generation, &link, term, printed)?;
            }
        }
        Ok(())
    }
}

const AUX_LIMIT: u64 = 2 * 1024 * 1024;

fn auxiliary_bytes(zip: &mut ZipArchive<&mut File>, path: &str) -> Option<Vec<u8>> {
    if zip.by_name(path).ok()?.size() > AUX_LIMIT {
        return None;
    }
    archive::read(zip, path).ok()
}

#[derive(Default)]
struct Publication<'z> {
    items: HashSet<&'z str>,
    plain: HashSet<&'z str>,
    nav: Vec<&'z str>,
    formats: HashMap<&'z str, image::ImageFormat>,
}

impl<'z> Publication<'z> {
    // archive::Entries deliberately hides the manifest. Reopen only the selected
    // package to discover non-spine page lists and declared plain-text resources.
    fn load(
        zip: &mut ZipArchive<&mut File>,
        entries: &archive::Entries<'z>,
        chapters: &Chapters,
    ) -> Self {
        let mut roots = Vec::new();
        if let Some(path) = entries.resolve("", "META-INF/container.xml")
            && let Some(bytes) = auxiliary_bytes(zip, path)
            && let Ok(xml) = archive::page_xml(bytes)
            && let Ok(doc) = roxmltree::Document::parse(&xml)
        {
            roots.extend(
                doc.descendants()
                    .filter(|n| n.has_tag_name("rootfile"))
                    .filter_map(|n| entries.resolve("", n.attribute("full-path")?)),
            );
        }
        roots.extend(
            zip.file_names()
                .filter(|s| archive::root_opf(s))
                .filter_map(|s| entries.resolve("", s)),
        );
        let mut visited = HashSet::new();
        for path in roots.into_iter().filter(|p| visited.insert(*p)).take(16) {
            let Ok(xml) = archive::read(zip, path).and_then(archive::page_xml) else {
                continue;
            };
            let Ok(doc) = roxmltree::Document::parse(&xml) else {
                continue;
            };
            let mut publication = Self::default();
            for item in doc.descendants().filter(|n| {
                n.has_tag_name("item") && n.parent().is_some_and(|p| p.has_tag_name("manifest"))
            }) {
                let Some(key) = item
                    .attribute("href")
                    .and_then(|h| entries.resolve(path, h))
                else {
                    continue;
                };
                publication.items.insert(key);
                let mime = item
                    .attribute("media-type")
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase();
                if mime == "text/plain" || (mime.is_empty() && is_txt(key)) {
                    publication.plain.insert(key);
                }
                if let Some(format) = image::ImageFormat::from_mime_type(&mime) {
                    publication.formats.insert(key, format);
                }
                if mime == "application/x-dtbncx+xml"
                    || item
                        .attribute("properties")
                        .is_some_and(|s| s.split_ascii_whitespace().any(|v| v == "nav"))
                {
                    publication.nav.push(key);
                }
            }
            if chapters.keys().any(|p| publication.items.contains(*p)) {
                return publication;
            }
        }
        Self::default()
    }
}

fn is_txt(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("txt"))
}

fn plain_body(bytes: &[u8]) -> Option<String> {
    if bytes.len() as u64 > AUX_LIMIT {
        return None;
    }
    let text = archive::decode_markup(bytes);
    if text.contains('\0') {
        return None;
    }
    if text.contains(HEIMU) {
        return Some(HEIMU.into());
    }
    let body: String = text
        .trim()
        .chars()
        .filter(|c| !c.is_control() || c.is_whitespace())
        .take(MAX_BODY + 1)
        .collect();
    (!body.is_empty()).then_some(body)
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

fn picture(node: Node, occurrence: usize, line: Option<&String>) -> Picture {
    let caption = node
        .ancestors()
        .find(|a| a.has_tag_name("figure"))
        .and_then(|f| f.descendants().find(|n| n.has_tag_name("figcaption")));
    let alt = node
        .attribute("alt")
        .or_else(|| node.attribute("aria-label"))
        .or_else(|| node.attribute("title"))
        .unwrap_or_default()
        .trim();
    if alt.contains(HEIMU) || caption.is_some_and(marked) || line.is_some_and(|s| s.contains(HEIMU))
    {
        return Picture {
            occurrence,
            alt: String::new(),
            caption: HEIMU.into(),
        };
    }
    Picture {
        occurrence,
        alt: alt.chars().take(512).collect(),
        caption: caption.map(index::visible_text).unwrap_or_default(),
    }
}

#[derive(Clone, Copy)]
struct Slot {
    image: usize,
    occurrence: usize,
    paragraph: usize,
    offset: usize,
}

// Use the actual stored slot occurrence. A missing src reserves nothing, while
// some archive versions reserve a slot for a declared but undecodable raster.
fn align_images(
    body: Node,
    slots: &[Slot],
    mut allowed: impl FnMut(&str) -> Option<bool>,
) -> BTreeMap<usize, Slot> {
    let mut ordinals = HashMap::new();
    let mut nodes = Vec::new();
    for node in body.descendants() {
        let Some(src) = image_source(node) else {
            continue;
        };
        let Some(valid) = allowed(src) else { continue };
        let next = ordinals.len();
        let ordinal = *ordinals.entry(src).or_insert(next);
        nodes.push((node.range().start, ordinal, valid));
    }
    let reserved = slots.len() == nodes.len();
    let mut aligned = BTreeMap::new();
    if !reserved && nodes.iter().filter(|n| n.2).count() != slots.len() {
        // A sanitizer removed an unknown element. An occurrence inferred by
        // shifting all subsequent images would point to the wrong illustration.
        return aligned;
    }
    let mut iter = slots.iter();
    for (start, ordinal, valid) in nodes {
        if !valid && !reserved {
            continue;
        }
        let Some(&slot) = iter.next() else { break };
        if valid && (!reserved || slot.image == ordinal) {
            aligned.insert(start, slot);
        }
    }
    aligned
}

fn image_target<'a, 'b>(node: Node<'a, 'b>) -> Option<Node<'a, 'b>> {
    if matches!(node.tag_name().name(), "img" | "image") {
        return Some(node);
    }
    let mut images = node
        .descendants()
        .filter(|n| matches!(n.tag_name().name(), "img" | "image"));
    let image = images.next()?;
    if images.next().is_some()
        || node.descendants().any(|n| {
            n.is_text()
                && !n.text().unwrap_or_default().trim().is_empty()
                && !n
                    .ancestors()
                    .any(|a| a.has_tag_name("figcaption") || excluded(a))
        })
    {
        return None;
    }
    Some(image)
}

fn position(
    chapter: usize,
    lines: &[String],
    positions: &BTreeMap<usize, (usize, usize)>,
    node: Node,
) -> Option<Position> {
    let (p, start) = positions
        .range(node.range().start..)
        .next()
        .map(|(_, v)| *v)
        .or_else(|| {
            lines
                .last()
                .map(|s| (lines.len() - 1, s.encode_utf16().count()))
        })?;
    Some((chapter, p, start))
}

fn invisible(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{200b}' | '\u{feff}' | '\u{2060}' | '\u{00ad}')
}

fn marker_only(text: &str) -> bool {
    let text = text.trim_matches(invisible);
    NOTE_NUMBER
        .find(text)
        .is_some_and(|m| m.end() == text.len())
}

fn definition_text(
    node: Node,
    path: &str,
    entries: &archive::Entries,
    origins: &HashSet<(&str, String)>,
    note: bool,
) -> String {
    // note_text starts after a return link and owns its paragraph continuation.
    // Passing the parent here would also capture prose before the marker.
    let extract = |n| note_text(n, path, entries, origins).unwrap_or_default();
    if return_link(node, path, entries, origins) {
        return extract(node);
    }
    if !matches!(node.tag_name().name(), "a" | "span" | "sup") {
        return extract(node);
    }
    let block = node.ancestors().skip(1).find(|n| {
        matches!(
            n.tag_name().name(),
            "p" | "li" | "aside" | "dd" | "blockquote"
        )
    });
    let own = extract(node);
    if !note && node.has_attribute("href") {
        return own;
    }
    let target = block.unwrap_or(node);
    let empty = own.trim_matches(invisible).is_empty() || note && marker_only(&own);
    if !empty
        || !note
            && block.is_some_and(|b| {
                b.descendants().any(|n| {
                    n.is_text()
                        && n.text()
                            .is_some_and(|t| !t.trim_matches(invisible).is_empty())
                })
            })
    {
        return extract(target);
    }

    // An empty anchor can sit inside a superscript, between two definitions
    // in a paragraph or immediately before the first explanation block.
    let mut text = String::new();
    let mut space = false;
    let boundary = |n: Node| identifier(n).is_some() || heading_level(n).is_some() || note_role(n);
    for inline in node.ancestors().take_while(|&n| n != target) {
        for next in inline.next_siblings().skip(1) {
            if next.descendants().any(boundary) {
                return text;
            }
            if return_link(next, path, entries, origins) {
                continue;
            }
            let part = extract(next);
            if part.contains(HEIMU) {
                return HEIMU.into();
            }
            if !part.is_empty() && text.len() <= MAX_BODY * 4 {
                if !text.is_empty()
                    && (space
                        || next
                            .text()
                            .is_some_and(|s| s.starts_with(char::is_whitespace)))
                {
                    text.push(' ');
                }
                text.push_str(&part);
            }
            space = next
                .text()
                .is_some_and(|s| s.ends_with(char::is_whitespace));
        }
    }
    if matches!(target.tag_name().name(), "li" | "aside" | "dd")
        || !text.trim_matches(invisible).is_empty() && !note
    {
        return text;
    }
    for next in target.next_siblings().skip(1).filter(|n| n.is_element()) {
        let standalone = matches!(next.tag_name().name(), "dd" | "aside" | "li");
        if !(continuation(next) || standalone && text.is_empty())
            || next.descendants().any(boundary)
        {
            break;
        }
        let part = extract(next);
        if part.contains(HEIMU) {
            return HEIMU.into();
        }
        if !part.is_empty() && text.len() <= MAX_BODY * 4 {
            if !text.is_empty() {
                text.push_str("\n\n");
            }
            text.push_str(&part);
        }
        if standalone {
            break;
        }
    }
    text
}

fn chapter_label(label: &str, title: Option<&str>, lines: &[String]) -> bool {
    let label = label.trim();
    if label.is_empty() {
        return false;
    }
    if title.is_some_and(|t| t.trim() == label) || lines.first().is_some_and(|s| s.trim() == label)
    {
        return true;
    }
    let lower = label.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "next" | "previous" | "上章" | "下章" | "上一章" | "下一章" | "注释页" | "註釋頁"
    ) || lower.starts_with("chapter ")
        || label.starts_with('第') && label.contains(['章', '节', '節', '卷', '部'])
}

fn route(
    link: &Reference,
    label: &str,
    semantic: Option<&'static str>,
    index: bool,
    landing: bool,
    title_link: bool,
    toc: bool,
) -> &'static str {
    let nav = link.navigation;
    if nav == Some("index_reference") || index && link.explicit.is_none() {
        return "index";
    }
    if nav == Some("page_reference") {
        return "cross_reference";
    }
    if nav == Some("cross_reference") || label.starts_with("参见") || label.starts_with("另见")
    {
        return "cross_reference";
    }
    // A TOC sometimes misuses noteref for its chapter numbers. Require a real
    // spine landing before overriding that markup, never a note or an image.
    if landing
        && semantic.is_none()
        && (toc || nav == Some("toc"))
        && (link.explicit.is_none() || link.fragment.is_empty())
    {
        return "toc";
    }
    if let Some(k) = link.explicit.or(semantic) {
        return k;
    }
    if landing && matches!(nav, Some("nav" | "chapter_nav")) {
        return nav.unwrap_or("nav");
    }
    if title_link && nav.is_none() {
        return "chapter_nav";
    }
    "cross_reference"
}

fn page_metadata(result: &mut Resolved, original: Option<&'static str>) {
    let Some(def) = &mut result.definition else {
        return;
    };
    if result.kind == "index" || original == Some("page_reference") {
        let p = &mut Rc::make_mut(def).preview;
        p.original = Some(if result.kind == "index" {
            "index_reference"
        } else {
            "page_reference"
        });
        p.printed = Some(result.label.clone());
    } else if let Some(k) = original.filter(|&k| k != result.kind) {
        Rc::make_mut(def).preview.original = Some(k);
    }
}

struct Pending<'z> {
    link: Reference<'z>,
    result: Resolved,
    landing: bool,
    matched_return: bool,
}
#[derive(Default)]
pub(crate) struct Notes<'z> {
    pending: Vec<Pending<'z>>,
    markers: markers::Index,
    positions: HashMap<usize, BTreeMap<usize, (usize, usize)>>,
    toc: HashSet<usize>,
    copyright: HashSet<usize>,
    failed: bool,
    plans: BTreeMap<usize, index::IndexChapterPlan>,
    titles: HashMap<usize, String>,
    page_docs: HashSet<usize>,
    page_lists: HashSet<usize>,
    slots: HashMap<usize, Vec<Slot>>,
}
impl<'z> Notes<'z> {
    pub(crate) fn mark_toc(&mut self, chapter: usize) {
        self.toc.insert(chapter);
    }
    pub(crate) fn collect(
        &mut self,
        chapter: usize,
        body: Node,
        mut links: Vec<Reference<'z>>,
        lines: &[String],
        slots: &[ps_reader_host::ImageSlot],
        title: &str,
    ) {
        let mut positions = BTreeMap::new();
        let mut ranges = markers::Ranges::default();
        let mut aligned = false;
        for skip in [true, false] {
            positions.clear();
            ranges = Default::default();
            for l in &mut links {
                l.span = None;
            }
            let mut iter = links.iter_mut().peekable();
            let mut last = None;
            aligned = walk_text(
                body,
                lines,
                skip,
                |node, paragraph, byte, start_utf16, len| {
                    let pos = node.range().start;
                    if last != Some((pos, paragraph)) {
                        positions.insert(pos, (paragraph, start_utf16));
                        ranges.record(node, paragraph, byte);
                        last = Some((pos, paragraph));
                    }
                    while iter.peek().is_some_and(|l| l.anchor.end <= pos) {
                        iter.next();
                    }
                    if let Some(l) = iter.peek_mut().filter(|l| l.anchor.contains(&pos)) {
                        let span = l.span.get_or_insert(Span {
                            paragraph,
                            bytes: byte..byte,
                            start_utf16,
                        });
                        if span.paragraph == paragraph {
                            span.bytes.end = byte + len;
                        }
                    }
                },
            );
            if aligned {
                break;
            }
        }
        if !aligned {
            self.failed = true;
            return;
        }
        let is_toc = |s: &str| {
            let s = s.trim().to_ascii_lowercase();
            matches!(
                s.as_str(),
                "toc"
                    | "目录"
                    | "目錄"
                    | "目次"
                    | "contents"
                    | "table of contents"
                    | "总目录"
                    | "總目錄"
            )
        };
        let copyright = |s: &str| {
            matches!(
                s.trim().to_ascii_lowercase().as_str(),
                "版权页"
                    | "版权"
                    | "版权信息"
                    | "版權頁"
                    | "版權資訊"
                    | "copyright"
                    | "copyright page"
            )
        };
        if copyright(title)
            || lines.first().is_some_and(|s| copyright(s))
            || role(body) == Some("copyright")
        {
            self.copyright.insert(chapter);
        }
        self.titles.insert(chapter, title.to_owned());
        if is_toc(title)
            || lines.first().is_some_and(|s| is_toc(s))
            || body
                .descendants()
                .any(|n| heading_level(n).is_some() && n.text().is_some_and(is_toc))
        {
            self.toc.insert(chapter);
        }
        if body
            .descendants()
            .any(|n| n.is_element() && index::printed_label(n).is_some())
        {
            self.page_docs.insert(chapter);
        }
        let structural = |token: &str| {
            body.descendants().any(|n| {
                matches!(
                    n.tag_name().name(),
                    "body" | "section" | "article" | "nav" | "div" | "ol" | "ul"
                ) && tokens(n).any(|t| t.trim_start_matches("doc-") == token)
            })
        };
        if structural("page-list") || structural("pagelist") {
            self.page_lists.insert(chapter);
        }
        if !self.copyright.contains(&chapter) && !self.toc.contains(&chapter) {
            if let Some(plan) = index::parse_index_chapter(
                lines,
                title,
                structural("index"),
                structural("backmatter"),
            ) {
                self.plans.insert(chapter, plan);
            } else {
                self.markers.collect(chapter, title, lines, ranges);
            }
        }
        if !slots.is_empty() {
            self.slots.insert(
                chapter,
                slots
                    .iter()
                    .map(|s| Slot {
                        image: s.image,
                        occurrence: s.occurrence,
                        paragraph: s.paragraph,
                        offset: s.offset_utf16.unwrap_or(0),
                    })
                    .collect(),
            );
        }
        for mut link in links {
            let (paragraph, start, label, image, point) = if let Some(span) = link.span.take() {
                (
                    span.paragraph,
                    span.start_utf16,
                    lines[span.paragraph][span.bytes].to_owned(),
                    None,
                    false,
                )
            } else if link.image.is_some() || link.explicit.is_some() {
                let (p, o) = positions
                    .range(link.anchor.end..)
                    .next()
                    .map(|(_, p)| *p)
                    .or_else(|| {
                        lines
                            .last()
                            .map(|s| (lines.len() - 1, s.encode_utf16().count()))
                    })
                    .unwrap_or_default();
                (p, o, "※".into(), None, true)
            } else {
                continue;
            };
            let result = Resolved {
                chapter,
                paragraph,
                start,
                label,
                image,
                point,
                kind: "internal_link",
                doc: link.doc.into(),
                fragment: link.fragment.clone(),
                target: None,
                definition: None,
            };
            self.pending.push(Pending {
                link,
                result,
                landing: false,
                matched_return: false,
            });
        }
        self.positions.insert(chapter, positions);
    }
    pub(crate) fn resolve(
        mut self,
        zip: &mut ZipArchive<&mut File>,
        entries: &archive::Entries<'z>,
        chapters: &HashMap<&str, (usize, &[String])>,
    ) -> Result<(Vec<Resolved>, bool)> {
        let publication = Publication::load(zip, entries, chapters);
        let mut list = index::PageList::new();
        let mut navs = publication.nav.clone();
        navs.extend(
            chapters
                .iter()
                .filter_map(|(&path, &(c, _))| self.page_lists.contains(&c).then_some(path)),
        );
        navs.sort_unstable();
        navs.dedup();
        for path in navs {
            if let Some(bytes) = auxiliary_bytes(zip, path)
                && let Ok(raw) = archive::page_xml(bytes)
            {
                let mut repaired = String::new();
                if let Ok(doc) = archive::parse_page(&raw, &mut repaired) {
                    index::collect_list(doc.root_element(), path, entries, &mut list);
                }
            }
        }
        let mut pages = index::PrintedPages::default();
        let mut wanted = BTreeMap::<&str, HashMap<String, Vec<usize>>>::new();
        let mut icons = HashMap::<&str, Vec<usize>>::new();
        for (i, p) in self.pending.iter().enumerate() {
            wanted
                .entry(p.link.doc)
                .or_default()
                .entry(p.link.fragment.clone())
                .or_default()
                .push(i);
            if p.link.image.is_some() && p.result.point {
                icons.entry(p.link.source).or_default().push(i);
                wanted.entry(p.link.source).or_default();
            }
        }
        for (&path, &(c, _)) in chapters {
            if self.page_docs.contains(&c) || list.contains_key(path) {
                wanted.entry(path).or_default();
            }
        }
        let mut readable = HashMap::new();
        let mut valid = HashSet::new();
        for (path, targets) in wanted {
            let spine = chapters.get(path).copied();
            if spine.is_none() && publication.plain.contains(path) {
                if let Some(indices) = targets.get("")
                    && let Some(bytes) = auxiliary_bytes(zip, path)
                    && let Some(body) = plain_body(&bytes)
                {
                    let def = Definition::new(&body, format!("{path}:auxiliary"), String::new());
                    for &i in indices {
                        let p = &mut self.pending[i];
                        let r = &mut p.result;
                        r.kind = route(
                            &p.link,
                            &r.label,
                            None,
                            self.plans.contains_key(&r.chapter),
                            false,
                            false,
                            false,
                        );
                        r.definition = Some(def.clone());
                        page_metadata(r, p.link.navigation);
                        valid.insert(i);
                    }
                }
                continue;
            }
            if is_txt(path) && !publication.plain.contains(path) {
                continue;
            }
            let bytes = if spine.is_some() {
                archive::read(zip, path).ok()
            } else {
                auxiliary_bytes(zip, path)
            };
            let Some(raw) = bytes.and_then(|bytes| archive::page_xml(bytes).ok()) else {
                continue;
            };
            let mut repaired = String::new();
            let Ok(doc) = archive::parse_page(&raw, &mut repaired) else {
                continue;
            };
            let body = doc
                .descendants()
                .find(|n| n.has_tag_name("body"))
                .unwrap_or(doc.root_element());
            let mut images = BTreeMap::new();
            if let Some((chapter, lines)) = spine {
                if let Some(positions) = self.positions.get(&chapter) {
                    index::map_pages(
                        &mut pages,
                        list.get(path),
                        path,
                        body,
                        chapter,
                        lines,
                        positions,
                    );
                }
                if let Some(slots) = self.slots.get(&chapter) {
                    images = align_images(body, slots, |src| {
                        let key = entries.resolve(path, src)?;
                        if !publication.items.contains(key) {
                            return None;
                        }
                        let format = publication.formats.get(key);
                        let valid = *readable.entry(key).or_insert_with(|| {
                            archive::read(zip, key).is_ok_and(|bytes| {
                                ps_reader_host::validate_image(&bytes).is_ok_and(|info| {
                                    format.is_none_or(|f| {
                                        image::ImageFormat::from_mime_type(info.mime) == Some(*f)
                                    })
                                })
                            })
                        });
                        (archive::raster(key) || valid && format.is_some()).then_some(valid)
                    });
                }
                for &i in icons.get(path).into_iter().flatten() {
                    let p = &mut self.pending[i];
                    if let Some(slot) = p.link.image.and_then(|pos| images.get(&pos)) {
                        p.result.image = Some(slot.occurrence);
                        p.result.paragraph = slot.paragraph;
                        p.result.start = slot.offset;
                    }
                }
            }
            let mut ids = HashMap::<&str, Vec<Node>>::new();
            ids.insert("", vec![body]);
            for node in body.descendants().filter(|n| n.is_element()) {
                if let Some(id) =
                    identifier(node).filter(|s| !s.is_empty() && targets.contains_key(*s))
                {
                    let nodes = ids.entry(id).or_default();
                    if nodes.len() < 128 {
                        nodes.push(node);
                    }
                }
            }
            for (id, refs) in targets {
                let Some(nodes) = ids.get(id.as_str()) else {
                    // Preserve a missing note in a validated document. Rejected URLs,
                    // scripts and self-links never reach this branch.
                    for i in refs {
                        let p = &mut self.pending[i];
                        if let Some(kind) = p.link.explicit
                            && p.link.navigation.is_none()
                            && !backlink(&p.result.label)
                            && !self.toc.contains(&p.result.chapter)
                            && !self.plans.contains_key(&p.result.chapter)
                        {
                            p.result.kind = kind;
                            p.result.definition = Some(Definition::new(
                                "",
                                format!("{path}:{kind}"),
                                p.result.label.clone(),
                            ));
                            valid.insert(i);
                        }
                    }
                    continue;
                };
                let origins: HashSet<_> = refs
                    .iter()
                    .filter_map(|i| {
                        let l = &self.pending[*i].link;
                        Some((l.source, l.source_id.clone()?))
                    })
                    .collect();
                for (occurrence, &node) in nodes.iter().enumerate() {
                    let picture_node = spine.and_then(|_| image_target(node));
                    if node
                        .ancestors()
                        .any(|n| excluded(n) && !(n.has_tag_name("svg") && picture_node.is_some()))
                        || node.has_attribute("href") && node.has_tag_name("a") && noteref(node)
                    {
                        continue;
                    }
                    let image = picture_node.and_then(|n| {
                        let slot = images.get(&n.range().start)?;
                        let line = spine.and_then(|(_, lines)| lines.get(slot.paragraph));
                        Some(picture(n, slot.occurrence, line))
                    });
                    if picture_node.is_some() && image.is_none() {
                        continue;
                    }
                    let target = spine.and_then(|(c, lines)| {
                        if id.is_empty() || image.is_some() {
                            return Some((c, 0, 0));
                        }
                        position(c, lines, self.positions.get(&c)?, node)
                    });
                    if spine.is_some() && target.is_none() {
                        continue;
                    }
                    let heading = node.ancestors().any(|n| heading_level(n).is_some())
                        || node
                            .first_element_child()
                            .is_some_and(|n| heading_level(n).is_some());
                    let landing = target
                        .is_some_and(|(_, p, o)| image.is_none() && (heading || p == 0 && o == 0));
                    let auxiliary = spine.is_none();
                    let semantic = node
                        .ancestors()
                        .find_map(kind)
                        .or_else(|| conventional(&id))
                        .or_else(|| {
                            if !auxiliary || !id.is_empty() {
                                return None;
                            }
                            let mut items = body.descendants().filter(|n| {
                                matches!(n.tag_name().name(), "aside" | "li") || kind(*n).is_some()
                            });
                            let item = items.next()?;
                            items
                                .next()
                                .is_none()
                                .then(|| kind(item).unwrap_or("footnote"))
                        });
                    // A reciprocal href identifies a source even when numbering
                    // and fragment ids restart in the same endnotes document.
                    let returns: HashSet<_> = node
                        .descendants()
                        .filter(|a| a.has_tag_name("a") && !a.ancestors().any(excluded))
                        .filter_map(|a| destination(path, a.attribute("href")?, entries))
                        .filter(|dest| origins.contains(dest))
                        .collect();
                    let mut definitions = HashMap::new();
                    let page_anchor = index::printed_label(node).is_some()
                        || list.get(path).is_some_and(|items| items.contains_key(&id));
                    for &i in &refs {
                        let p = &mut self.pending[i];
                        let l = &p.link;
                        if l.navigation == Some("backlink") || backlink(&p.result.label) {
                            continue;
                        }
                        let matched_return = l
                            .source_id
                            .as_ref()
                            .is_some_and(|id| returns.contains(&(l.source, id.clone())));
                        if nodes.len() > 1
                            && !matched_return
                            && (p.matched_return || !returns.is_empty() && l.source_id.is_some())
                        {
                            continue;
                        }
                        let mut r = p.result.clone();
                        r.target = target;
                        let corroborated = l.sup
                            && (matches!(node.tag_name().name(), "aside" | "li") || matched_return);
                        let inferred = semantic.or_else(|| {
                            (corroborated
                                || r.label.contains(['注', '註'])
                                    && r.label.chars().any(|c| c.is_ascii_digit()))
                            .then_some("footnote")
                        });
                        let title_link = landing
                            && (heading && index::visible_text(node) == r.label.trim()
                                || id.is_empty()
                                    && spine.is_some_and(|(c, lines)| {
                                        chapter_label(
                                            &r.label,
                                            self.titles.get(&c).map(String::as_str),
                                            lines,
                                        )
                                    }));
                        r.kind = route(
                            l,
                            &r.label,
                            inferred,
                            self.plans.contains_key(&r.chapter),
                            landing && nodes.len() == 1,
                            title_link && nodes.len() == 1,
                            self.toc.contains(&r.chapter),
                        );
                        let page_ref = l.navigation == Some("page_reference")
                            || (page_anchor
                                && r.kind == "cross_reference"
                                && index::is_page_reference(&r.label));
                        if r.channel() == "annotation" {
                            let def = definitions.entry((r.kind, page_ref)).or_insert_with(|| {
                                let line = target.and_then(|(_, paragraph, _)| {
                                    spine.and_then(|(_, lines)| lines.get(paragraph))
                                });
                                let text = if let Some(pic) = &image {
                                    if pic.caption.is_empty() {
                                        pic.alt.clone()
                                    } else {
                                        pic.caption.clone()
                                    }
                                } else if line.is_some_and(|s| s.contains(HEIMU)) {
                                    HEIMU.into()
                                } else if (r.kind == "index" || page_ref)
                                    && let Some((_, _, start)) = target
                                    && let Some(line) = line
                                {
                                    index::excerpt(line, start)
                                } else {
                                    definition_text(
                                        node,
                                        path,
                                        entries,
                                        &origins,
                                        matches!(r.kind, "footnote" | "endnote" | "annotation"),
                                    )
                                };
                                let text = if text.trim_matches(invisible).is_empty()
                                    || matches!(r.kind, "footnote" | "endnote" | "annotation")
                                        && (marker_only(&text) || backlink(&text))
                                {
                                    String::new()
                                } else {
                                    text
                                };
                                let mut def = Definition::new(
                                    &text,
                                    format!("{path}:{}", r.kind),
                                    r.label.clone(),
                                );
                                let preview = &mut Rc::make_mut(&mut def).preview;
                                preview.image = image.clone();
                                preview.unavailable &= image.is_none();
                                preview.occurrence = (nodes.len() > 1).then_some(occurrence);
                                def
                            });
                            r.definition = Some(def.clone());
                            page_metadata(
                                &mut r,
                                if page_ref {
                                    Some("page_reference")
                                } else {
                                    l.navigation
                                },
                            );
                        }
                        if valid.insert(i)
                            || matched_return && !p.matched_return
                            || p.result.preview_kind() == "unavailable"
                                && r.preview_kind() != "unavailable"
                        {
                            p.matched_return = matched_return;
                            p.landing = landing
                                && nodes.len() == 1
                                && inferred.is_none()
                                && !page_ref
                                && r.kind != "index";
                            p.result = r;
                        } else if r.preview_kind() != "unavailable" {
                            p.result.add_candidate(&r);
                        }
                    }
                }
            }
        }
        let mut stats = HashMap::<(usize, usize), (usize, HashSet<usize>, usize)>::new();
        for &i in &valid {
            let p = &self.pending[i];
            for &region in &p.link.regions {
                let (total, distinct, notes) = stats.entry((p.result.chapter, region)).or_default();
                *total += 1;
                if p.landing
                    && let Some((chapter, _, _)) = p.result.target
                {
                    distinct.insert(chapter);
                }
                if !p.landing && p.result.definition.is_some() {
                    *notes += 1;
                }
            }
        }
        // Keep inferred TOC scoped to the actual navigation region so mixed
        // chapters with an embedded nav block never swallow prose footnotes.
        // A region containing a resolved non-landing note definition is never
        // treated as a pure TOC container; whole-chapter TOC status comes only
        // from explicit document-level evidence (title, heading, or role).
        let toc_regions: HashSet<(usize, usize)> = stats
            .iter()
            .filter_map(|(&(chapter, region), (n, unique, notes))| {
                (*n >= 4 && unique.len() * 10 >= n * 7 && *notes == 0).then_some((chapter, region))
            })
            .collect();
        let mut resolved = vec![];
        let mut counts = HashMap::<(usize, bool), usize>::new();
        for (i, p) in self.pending.into_iter().enumerate() {
            if !valid.contains(&i) {
                continue;
            }
            let in_toc_region = p
                .link
                .regions
                .iter()
                .any(|&region| toc_regions.contains(&(p.result.chapter, region)));
            let mut r = p.result;
            // A dense region can suggest a TOC, but replacing an established
            // navigation kind loses the source evidence used by Notes::resolve.
            if p.landing
                && !matches!(r.kind, "chapter_nav" | "nav")
                && (in_toc_region || self.toc.contains(&r.chapter))
                && !matches!(
                    p.link.navigation,
                    Some("page_reference" | "index_reference" | "cross_reference")
                )
                && !self.plans.contains_key(&r.chapter)
                && (p.link.explicit.is_none()
                    || self.toc.contains(&r.chapter) && p.link.fragment.is_empty())
                && !r.label.starts_with("参见")
                && !r.label.starts_with("另见")
            {
                r.kind = "toc";
                r.definition = None;
            }
            let count = counts
                .entry((r.chapter, r.definition.is_some()))
                .or_default();
            if *count < MAX_REFERENCES {
                *count += 1;
                resolved.push(r);
            }
        }
        index::expand(self.plans, chapters, &pages, &mut resolved);
        self.markers.resolve(chapters, &self.toc, &mut resolved);
        resolved.sort_by_key(|r| (r.chapter, r.paragraph, r.start));
        Ok((resolved, !self.failed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Mode, Partition, import};
    use std::io::Write;
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn import_notes(
        source: &str,
        notes: &str,
        check: impl FnOnce(&Partition) -> Result<()>,
    ) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("targets.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        for (name, content) in [
            (
                "META-INF/container.xml",
                r#"<container><rootfile full-path="book.opf"/></container>"#,
            ),
            (
                "book.opf",
                r#"<package><manifest>
             <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
             <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
             </manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>"#,
            ),
            ("a.xhtml", source),
            ("b.xhtml", notes),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            zip.write_all(content.as_bytes())?;
        }
        zip.finish()?;
        let mut p = Partition::open(dir.path(), "device")?;
        import(&mut p, &path, Mode::Link)?;
        check(&p)
    }

    #[test]
    fn exact_backlinks_disambiguate_reused_ids_and_local_numbers() -> Result<()> {
        import_notes(
            r##"<body><p>甲<a id="ref1" role="doc-noteref" href="b.xhtml#fn1">[1]</a>
            乙<a id="ref2" role="doc-noteref" href="b.xhtml#fn1">[1]</a>
            丙<a role="doc-noteref" href="#fn1">[1]</a></p><aside id="fn1">本章</aside></body>"##,
            r#"<body><section role="doc-endnotes">
            <p><a id="fn1" href="a.xhtml#ref2">[1]</a>乙的尾注</p>
            <p><a id="fn1" href="a.xhtml#ref1"><sup>[1]</sup></a>甲的<em>尾注</em></p>
            </section></body>"#,
            |p| {
                let rows = p.db.prepare("SELECT l.target_chapter,d.body_text,l.candidates_json
                    FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
                    WHERE l.chapter_index=0 ORDER BY l.ordinal")?
                    .query_map([], |r| Ok((r.get::<_,usize>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert_eq!(
                    rows,
                    [
                        (1, "甲的尾注".into(), None),
                        (1, "乙的尾注".into(), None),
                        (0, "本章".into(), None)
                    ]
                );
                Ok(())
            },
        )
    }

    #[test]
    fn empty_anchor_follows_explanation_but_not_another_note_or_heading() -> Result<()> {
        import_notes(
            r#"<body><p>正文<a href="b.xhtml#fn1">[1]</a><a href="b.xhtml#fn2">[2]</a>
            <a role="doc-noteref" href="b.xhtml#absent">[3]</a></p></body>"#,
            r#"<body><a id="fn1"/><p>同级解释</p><p>[4] 别的注释</p>
            <p><a id="fn2" role="doc-backlink" href="a.xhtml#r2">[2]</a></p>
            <h2>另一节</h2><p>不能借用</p></body>"#,
            |p| {
                let rows =
                    p.db.prepare(
                        "SELECT l.preview_kind,d.body_text FROM epub_links l
                    JOIN epub_definitions d USING(book_id,generation,definition_id)
                    WHERE l.chapter_index=0 ORDER BY l.ordinal",
                    )?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert_eq!(
                    rows,
                    [
                        ("text".into(), "同级解释".into()),
                        ("unavailable".into(), String::new()),
                        ("unavailable".into(), String::new())
                    ]
                );
                Ok(())
            },
        )
    }

    #[test]
    fn empty_inline_anchors_keep_only_their_own_text() -> Result<()> {
        import_notes(
            r#"<body><p>正文<a href="b.xhtml#fn1">[1]</a><a href="b.xhtml#fn2">[2]</a>
            <a href="b.xhtml#fn3">[3]</a></p></body>"#,
            r#"<body><p>不属于注释<sup><a id="fn1"/></sup>甲<em>乙</em><a id="fn2"/>丙</p>
            <aside id="fn3">[3]</aside></body>"#,
            |p| {
                let rows =
                    p.db.prepare(
                        "SELECT body_text,preview_kind FROM epub_definitions
                    ORDER BY fragment",
                    )?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert_eq!(
                    rows,
                    [
                        ("甲乙".into(), "text".into()),
                        ("丙".into(), "text".into()),
                        (String::new(), "unavailable".into())
                    ]
                );
                Ok(())
            },
        )
    }

    #[test]
    fn candidates_keep_distinct_sources_and_full_text_beyond_the_excerpt() -> Result<()> {
        let prefix = "𠮷".repeat(320);
        import_notes(
            r#"<body><p>正文<a href="b.xhtml#fn1">[1]</a></p></body>"#,
            &format!(
                r#"<body><p id="fn1"/><p id="fn1">{prefix}甲</p><p id="fn1">{prefix}乙</p></body>"#
            ),
            |p| {
                let (body, data): (String, String) = p.db.query_row(
                    "SELECT body_text,candidates_json FROM epub_definitions WHERE fragment='fn1'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                assert_eq!(body, format!("{prefix}甲"));
                let values: Vec<serde_json::Value> = serde_json::from_str(&data)?;
                assert_eq!(values.len(), 2);
                assert_ne!(values[0]["label"], values[1]["label"]);
                for (c, end) in values.iter().zip(["甲", "乙"]) {
                    assert_eq!(c["source"], c["label"]);
                    assert_eq!(c["previewKind"], "definition");
                    assert_eq!(c["chapterIndex"], 1);
                    assert_eq!(c["documentKey"], "b.xhtml");
                    assert_eq!(c["fragment"], "fn1");
                    assert_eq!(c["excerpt"], prefix);
                    assert_eq!(c["body"], format!("{prefix}{end}"));
                }
                Ok(())
            },
        )
    }

    #[test]
    fn mixed_navigation_regions_keep_semantic_previews() {
        let mut link = Reference {
            anchor: 0..1,
            doc: "chapter.xhtml",
            fragment: String::new(),
            source: "source.xhtml",
            source_id: None,
            explicit: None,
            navigation: Some("toc"),
            sup: false,
            span: None,
            image: None,
            regions: vec![1],
        };
        assert_eq!(route(&link, "章", None, false, true, true, true), "toc");
        link.fragment = "entry".to_owned();
        link.explicit = Some("footnote");
        for landing in [false, true] {
            assert_eq!(
                route(&link, "①", None, false, landing, false, true),
                "footnote"
            );
        }
        link.explicit = None;
        link.navigation = Some("index_reference");
        assert_eq!(route(&link, "12", None, false, true, true, true), "index");
        link.navigation = Some("page_reference");
        assert_eq!(
            route(&link, "102–105", None, false, true, true, true),
            "cross_reference"
        );
        link.navigation = None;
        for kind in ["endnote", "glossary", "citation"] {
            assert_eq!(
                route(&link, "条目", Some(kind), false, false, false, false),
                kind
            );
        }
    }

    #[test]
    fn image_occurrence_uses_the_exact_node_and_archive_slots() -> Result<()> {
        let doc = roxmltree::Document::parse(
            r#"<body><img src="missing"/><img src="broken"/><img src="same"/>
               <figure id="target"><img src="same" alt="第二张"/>
               <figcaption>图 <em>二</em></figcaption></figure><p>下一段</p></body>"#,
        )?;
        let root = doc.root_element();
        let figure = root
            .descendants()
            .find(|n| identifier(*n) == Some("target"))
            .unwrap();
        let node = image_target(figure).unwrap();
        let slot = |occurrence, image| Slot {
            occurrence,
            image,
            paragraph: 0,
            offset: 0,
        };
        for (slots, expected) in [
            (vec![slot(0, 0), slot(1, 1), slot(2, 1)], 2),
            (vec![slot(0, 0), slot(1, 0)], 1),
        ] {
            let images = align_images(root, &slots, |s| match s {
                "missing" => None,
                "broken" => Some(false),
                _ => Some(true),
            });
            assert_eq!(images.len(), 2);
            let pic = picture(node, images[&node.range().start].occurrence, None);
            assert_eq!(pic.occurrence, expected);
            assert_eq!(pic.alt, "第二张");
            assert_eq!(pic.caption, "图 二");
        }
        assert!(image_target(root).is_none());
        Ok(())
    }

    #[test]
    fn plain_auxiliary_text_is_bounded_and_rejects_binary_data() {
        let long = "𠮷".repeat(MAX_BODY + 30);
        let body = plain_body(long.as_bytes()).unwrap();
        let def = Definition::new(&body, String::new(), String::new());
        assert_eq!(def.body.chars().count(), MAX_BODY);
        assert!(def.truncated);
        assert!(plain_body(b"invalid\0text").is_none());
        assert!(plain_body(&vec![b'a'; AUX_LIMIT as usize + 1]).is_none());
    }

    #[test]
    fn imported_index_references_preview_page_lists_images_and_auxiliary_documents() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("preview.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        let options = SimpleFileOptions::default();
        for (name, text) in [
            (
                "META-INF/container.xml",
                r#"<container><rootfile full-path="book.opf"/></container>"#,
            ),
            (
                "book.opf",
                r#"<package><manifest>
                <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
                <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
                <item id="i" href="index.xhtml" media-type="application/xhtml+xml"/>
                <item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
                <item id="aux" href="extra.xhtml" media-type="application/xhtml+xml"/>
                <item id="txt" href="extra.txt" media-type="text/plain"/>
                <item id="pic" href="pic.png" media-type="image/png"/>
                </manifest><spine><itemref idref="a"/><itemref idref="b"/><itemref idref="i"/></spine></package>"#,
            ),
            (
                "nav.xhtml",
                r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
                <nav epub:type="page-list"><a href="b.xhtml#start">12</a></nav></body></html>"#,
            ),
            (
                "a.xhtml",
                r#"<html><body><p><a class="index-reference" href="b.xhtml#start">索引项</a>
                <a class="page-reference" href="b.xhtml#page102">102–105</a>
                <a href="b.xhtml#picture">插图</a><a href="extra.xhtml#def">释义</a>
                <a href="extra.txt">附录</a><a href="b.xhtml">第二章</a>
                <a href="b.xhtml#ambiguous">对照</a><a href="b.xhtml">补充讨论</a></p></body></html>"#,
            ),
            (
                "b.xhtml",
                r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
                <h1>第二章</h1><p>🧪<span id="start"/>印刷页正文</p>
                <p id="page102">甲页</p><p><span epub:type="pagebreak" title="103"/>乙页</p>
                <p><span role="doc-pagebreak" aria-label="104"/>丙页</p><p id="page105">丁页</p>
                <img src="missing.png"/><img src="pic.png"/>
                <figure><img id="picture" src="pic.png" alt="插图二"/><figcaption>图说</figcaption></figure>
                <p>下一段</p><p id="ambiguous">候选甲</p><p id="ambiguous">候选乙</p></body></html>"#,
            ),
            (
                "index.xhtml",
                r#"<html><body class="index"><h1>索引</h1>
                <p>炼金术 12，38，102–105，217</p><p>冶金 <a href="b.xhtml#page105">12</a></p>
                </body></html>"#,
            ),
            (
                "extra.xhtml",
                r#"<html><body><p id="def">词条<script>ignore()</script>释义</p></body></html>"#,
            ),
            ("extra.txt", "附录正文"),
        ] {
            zip.start_file(name, options)?;
            zip.write_all(text.as_bytes())?;
        }
        zip.start_file("pic.png", options)?;
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(16, 16, image::Rgba([1, 2, 3, 255]))
            .write_to(&mut bytes, image::ImageFormat::Png)?;
        zip.write_all(bytes.get_ref())?;
        zip.finish()?;
        let mut p = Partition::open(dir.path(), "device")?;
        import(&mut p, &path, Mode::Link)?;
        let count = |condition: &str| -> Result<usize> {
            let sql = format!(
                "SELECT count(*) FROM epub_links l LEFT JOIN epub_definitions d
                 USING(book_id,generation,definition_id) WHERE {condition}"
            );
            Ok(p.db.query_row(&sql, [], |r| r.get(0))?)
        };
        assert_eq!(
            count("channel='navigation' AND l.kind='chapter_nav' AND l.label='第二章'")?,
            1
        );
        assert_eq!(
            count("channel='annotation' AND l.kind='index' AND l.label='索引项'")?,
            1
        );
        assert_eq!(
            count("channel='annotation' AND l.label='补充讨论' AND l.target_chapter=1")?,
            1
        );
        assert_eq!(
            count("l.chapter_index=2 AND l.kind='index' AND channel='annotation'")?,
            5
        );
        assert_eq!(
            count(
                "l.chapter_index=2 AND l.label='12' AND l.target_offset_utf16=2 AND d.body_text='印刷页正文'"
            )?,
            1
        );
        assert_eq!(
            count("l.label='12' AND l.target_fragment='page105' AND d.body_text='丁页'")?,
            1
        );
        assert_eq!(
            count("l.label='217' AND l.target_chapter IS NULL AND d.body_text=''")?,
            1
        );
        assert_eq!(
            count("l.label='插图' AND l.target_paragraph IS NULL AND d.body_text='图说'")?,
            1
        );
        assert_eq!(
            count("l.target_chapter IS NULL AND d.body_text IN ('词条释义','附录正文')")?,
            2
        );
        if p.db.query_row(
            "SELECT count(*) FROM pragma_table_info('epub_links') WHERE name='preview_kind'",
            [],
            |r| r.get::<_, usize>(0),
        )? > 0
        {
            assert_eq!(
                count("l.label='插图' AND l.target_occurrence=1 AND d.image_alt='插图二'")?,
                1
            );
            assert_eq!(
                count("l.label='102–105' AND json_array_length(l.candidates_json)=4")?,
                2
            );
            assert_eq!(count("l.label='217' AND l.preview_kind='unavailable'")?, 1);
            assert_eq!(
                count("l.label='对照' AND json_array_length(l.candidates_json)=2")?,
                1
            );
        }
        Ok(())
    }
}
