//! Presentation is a sidecar. Never replace text or recompute mark offsets.
use super::*;
use crate::{archive::Entries, publisher_fonts::Fonts, publisher_styles::Sheet};
use roxmltree::{Document, Node};
use serde_json::{Value as V, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use zip::ZipArchive;

fn is_frame(kind: &str) -> bool {
    matches!(kind, "box" | "aside" | "callout")
}

// Some converters put a single decorative wrapper around sibling notes.
// Only promote it when every direct content node is explicitly a note.
fn wraps_only_notes(n: Node) -> bool {
    let mut found = false;
    for child in n.children() {
        if child.is_element() {
            if crate::publisher_styles::role(child) != Some("footnote") {
                return false;
            }
            found = true;
        } else if child.is_text() && child.text().is_some_and(|s| !s.trim().is_empty()) {
            return false;
        }
    }
    found
}

fn group_kind(n: Node, style: &V) -> Option<&'static str> {
    let tag = n.tag_name().name();
    match tag {
        "figure" => return Some("figure"),
        "ol" | "ul" | "dl" => return Some("list"),
        "table" => return Some("table"),
        "p" => return (style["semanticRole"] == "toc").then_some("toc"),
        "li" | "dd" if crate::publisher_styles::is_single_note_container(n) => {
            return Some("notes");
        }
        "div" | "section" | "article" | "body" | "aside" | "nav" | "main" | "header" | "footer"
        | "address" | "blockquote" => {}
        _ => return None,
    }
    // Use only this element's role. Inherited text roles must not create a
    // second letter/verse group for every nested wrapper.
    let role = crate::publisher_styles::role(n);
    match role {
        Some("footnote") => return Some("notes"),
        Some(
            r @ ("quote" | "epigraph" | "letter" | "verse" | "copyright" | "title_page" | "toc"
            | "dedication"),
        ) => return Some(r),
        _ => {}
    }
    for token in [
        n.attribute(("http://www.idpf.org/2007/ops", "type")),
        n.attribute("role"),
        n.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_ascii_whitespace)
    {
        match token.to_ascii_lowercase().trim_start_matches("doc-") {
            "box" | "boxed" | "textbox" | "text-box" => return Some("box"),
            "callout" | "notice" | "warning" | "tip" => return Some("callout"),
            "aside" | "sidebar" | "complementary" => return Some("aside"),
            "index" | "back-index" => return Some("index"),
            "dialogue" | "dialog" | "dialogue-group" => return Some("dialogue"),
            "figure" => return Some("figure"),
            "list" => return Some("list"),
            "table" => return Some("table"),
            _ => {}
        }
    }
    if role.is_some_and(is_frame) {
        return role;
    }
    if tag == "aside" {
        return Some("aside");
    }
    // Spacing, pagination and border resets don't imply a visible frame.
    let owns_box = ["borderTop", "borderRight", "borderBottom", "borderLeft"]
        .iter()
        .any(|side| style[*side]["width"].as_f64().is_some_and(|w| w > 0.))
        || style["backgroundColor"]
            .as_str()
            .is_some_and(|v| v != "none");
    (owns_box && tag != "body").then_some("box")
}
#[derive(Default)]
struct Groups {
    active: Vec<(usize, usize)>,
    data: Vec<V>,
}
impl Groups {
    fn classify(&self, n: Node, style: &mut V) -> Option<&'static str> {
        let mut kind = group_kind(n, style);
        let in_toc = self
            .active
            .iter()
            .any(|(_, i)| self.data[*i]["kind"] == "toc");
        if in_toc || kind == Some("toc") {
            // Converters use quoted paragraphs for indentation and dashed
            // link borders for leaders. Keep the navigation and its text,
            // without painting a quotation bar or a second annotation rule.
            let fields = style.as_object_mut()?;
            fields.remove("borderLeft");
            if fields
                .get("borderBottom")
                .is_some_and(|b| matches!(b["style"].as_str(), Some("dashed" | "dotted")))
            {
                fields.remove("borderBottom");
            }
            if fields.get("whiteSpace").and_then(V::as_str) == Some("nowrap") {
                fields.remove("whiteSpace");
            }
            if matches!(
                style["semanticRole"].as_str(),
                Some("quote" | "footnote" | "box" | "aside" | "callout")
            ) {
                style["semanticRole"] = json!("toc");
            }
            if in_toc
                && matches!(
                    kind,
                    Some("toc" | "quote" | "notes" | "box" | "aside" | "callout")
                )
            {
                return None;
            }
            return kind;
        }
        if kind.is_none() && !text_block(n.tag_name().name()) {
            return None;
        }
        // Look past intervening lists and quotations without flattening them.
        let owner = self.active.iter().rev().find_map(|(_, i)| {
            self.data[*i]["kind"]
                .as_str()
                .filter(|k| *k == "notes" || is_frame(k))
        });
        if kind.is_some_and(is_frame) && wraps_only_notes(n) {
            kind = Some("notes");
            style["semanticRole"] = json!("footnote");
        }
        if (owner.is_some() && kind.is_some_and(is_frame))
            || (owner == Some("notes") && kind == Some("notes"))
        {
            kind = None;
        }
        // Only the outer group paints. Keep text properties, spacing and
        // fixed-layout coordinates on their original elements.
        if (owner.is_some() || kind == Some("notes"))
            && !matches!(n.tag_name().name(), "table" | "td" | "th")
        {
            style
                .as_object_mut()?
                .retain(|k, _| !k.starts_with("border") && k != "backgroundColor");
        }
        if kind == Some("notes") {
            style["borderTop"] = json!({"width":1,"style":"solid"});
        }
        // A frame is a group kind, not inheritable paragraph/run typography.
        if (owner.is_some() || kind.is_some())
            && style["semanticRole"].as_str().is_some_and(is_frame)
        {
            if owner == Some("notes") {
                style["semanticRole"] = json!("footnote");
            } else {
                style.as_object_mut()?.remove("semanticRole");
            }
        }
        kind
    }

    fn open(&mut self, n: Node, kind: &str, style: Option<String>) {
        if self.data.len() >= 4096 {
            return;
        }
        let index = self.data.len();
        let mut group = json!({"id":format!("g{index}"),"kind":kind});
        if let Some(id) = style {
            group["styleId"] = json!(id);
        }
        if let Some((_, parent)) = self.active.last() {
            group["parentId"] = self.data[*parent]["id"].clone();
        }
        if kind == "list" {
            group["ordered"] = json!(n.has_tag_name("ol"));
        }
        self.data.push(group);
        self.active.push((n.range().end, index));
    }
    fn record(&mut self, i: usize, p: &mut V) {
        let mut parent = None;
        for (_, index) in &mut self.active {
            if self.data[*index]["endExclusive"]
                .as_u64()
                .is_some_and(|end| end < i as u64)
            {
                // Never extend a container over an unverified paragraph. Reopen
                // outermost first so nested fragments get the new parentId.
                if self.data.len() >= 4096 {
                    break;
                }
                let mut next = self.data[*index].clone();
                *index = self.data.len();
                next["id"] = json!(format!("g{index}"));
                next["start"] = json!(i);
                self.data.push(next);
            }
            let g = &mut self.data[*index];
            if let Some(id) = parent.take() {
                g["parentId"] = id;
            }
            parent = Some(g["id"].clone());
            if g["start"].is_null() {
                g["start"] = json!(i);
            }
            g["endExclusive"] = json!(i + 1);
            p["groupId"] = g["id"].clone();
        }
    }
}

fn excluded(tag: &str) -> bool {
    matches!(
        tag,
        "script" | "template" | "style" | "rt" | "rp" | "rtc" | "noscript"
    )
}

fn text_block(tag: &str) -> bool {
    matches!(
        tag,
        "p" | "div"
            | "section"
            | "article"
            | "blockquote"
            | "body"
            | "li"
            | "h1"
            | "h2"
            | "h3"
            | "h4"
            | "h5"
            | "h6"
            | "pre"
            | "td"
            | "th"
            | "figcaption"
            | "caption"
            | "aside"
            | "header"
            | "footer"
            | "main"
            | "address"
            | "dt"
            | "dd"
    )
}

// Map normalized source byte offsets to *existing* paragraph indices. No
// normalized offset is ever used as a reader anchor. Keep the fast, exact
// path independent of DOM block boundaries (br, split/merged paragraphs).
fn aligned(body: Node, lines: &[String]) -> Option<Vec<(usize, usize)>> {
    let mut source = String::new();
    let mut boundaries = vec![0];
    let mut owner = None;
    let mut skip = 0;
    for n in body.descendants() {
        if n.range().start < skip {
            continue;
        }
        if n.is_element() && excluded(n.tag_name().name()) {
            skip = n.range().end;
            continue;
        }
        if !n.is_text() {
            continue;
        }
        let value = n.text()?.trim();
        if value.is_empty() {
            continue;
        }
        let block = n
            .ancestors()
            .take(66)
            .find(|a| text_block(a.tag_name().name()))
            .map(|n| n.id());
        if owner != block && !source.is_empty() {
            if boundaries.len() > 65536 {
                return None;
            }
            boundaries.push(source.len());
        }
        owner = block;
        source.extend(value.chars().filter(|c| !c.is_whitespace()));
    }
    let mut target = String::new();
    let mut rows = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let start = target.len();
        target.extend(line.chars().filter(|c| !c.is_whitespace()));
        if target.len() > start {
            rows.push((start, i));
        }
    }
    if source == target {
        return Some(rows);
    }
    if source.is_empty() || rows.is_empty() {
        return Some(Vec::new());
    }
    boundaries.push(source.len());
    let blocks: Vec<_> = boundaries.windows(2).map(|w| &source[w[0]..w[1]]).collect();
    let expected: Vec<_> = rows
        .iter()
        .enumerate()
        .map(|(i, &(start, _))| &target[start..rows.get(i + 1).map_or(target.len(), |r| r.0)])
        .collect();
    // A complete run may span several source blocks or stored lines. Stop
    // only where both sides end a block, never in a paragraph's common prefix.
    let prefix = source
        .bytes()
        .zip(target.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    let (mut left, mut first) = (0, 0);
    for i in 1..=rows.len() {
        let end = rows.get(i).map_or(target.len(), |r| r.0);
        if end > prefix {
            break;
        }
        if let Ok(block) = boundaries.binary_search(&end) {
            left = block;
            first = i;
        }
    }
    let mut verified = rows[..first].to_vec();
    let suffix = source[boundaries[left]..]
        .bytes()
        .rev()
        .zip(target[boundaries[left]..].bytes().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (mut right, mut last) = (blocks.len(), rows.len());
    for i in (first..rows.len()).rev() {
        let len = target.len() - rows[i].0;
        if len > suffix {
            break;
        }
        if let Ok(block) = boundaries.binary_search(&(source.len() - len)) {
            right = block;
            last = i;
        }
    }
    // Recover interior islands only from whole, ordered blocks. Repeated
    // text cannot serve as a resynchronization point across a gap.
    fn unique<'s>(values: &[&'s str]) -> HashMap<&'s str, Option<usize>> {
        let mut map = HashMap::new();
        for (i, &value) in values.iter().enumerate() {
            map.entry(value)
                .and_modify(|index| *index = None)
                .or_insert(Some(i));
        }
        map
    }
    let middle = &blocks[left..right];
    let from = unique(middle);
    let to = unique(&expected[first..last]);
    let mut next = 0;
    for (i, &text) in middle.iter().enumerate() {
        if from[text].is_some()
            && let Some(&Some(j)) = to.get(text)
            && j >= next
        {
            verified.push((boundaries[left + i], rows[first + j].1));
            next = j + 1;
        }
    }
    for &(offset, i) in &rows[last..] {
        verified.push((source.len() - (target.len() - offset), i));
    }
    Some(verified)
}

fn viewport(root: Node) -> Option<V> {
    let s = root
        .descendants()
        .find(|n| n.has_tag_name("meta") && n.attribute("name") == Some("viewport"))?
        .attribute("content")?;
    let dimension = |key| {
        s.split([',', ';'])
            .filter_map(|s| s.split_once('='))
            .find(|(k, _)| k.trim() == key)?
            .1
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| (64..=8192).contains(n))
    };
    Some(json!({"width":dimension("width")?,"height":dimension("height")?}))
}

// The legacy archive entry point supplies only stored lines. Replay the same
// host segmenter with a distinct local ordinal per DOM image (including
// repeated sources). Accept its ImageSlots only when the stored rows agree.
// No empty paragraph is ever used to infer an image's position.
fn replay_slots<'a>(
    body: Node,
    lines: &[String],
    fixed: bool,
    z: &mut ZipArchive<&mut File>,
    entries: &Entries<'a>,
    key: &str,
    manifest: &HashSet<&'a str>,
) -> Vec<(usize, ps_reader_host::ImageSlot)> {
    let mut nodes = Vec::new();
    let mut inline = Vec::new();
    let mut cache = HashMap::new();
    let mut budget = 64u64 << 20;
    let mut html = String::new();
    let source = body.document().input_text();
    let mut cursor = body.range().start;
    for wrapper in body
        .descendants()
        .filter(|n| matches!(n.tag_name().name(), "img" | "image" | "svg"))
    {
        let range = wrapper.range();
        if range.start < cursor {
            continue;
        }
        html.push_str(&source[cursor..range.start]);
        cursor = range.end;
        for node in wrapper
            .descendants()
            .filter(|n| matches!(n.tag_name().name(), "img" | "image"))
        {
            let src = if node.has_tag_name("img") {
                node.attribute("src")
            } else {
                node.attribute("href")
                    .or_else(|| node.attribute(("http://www.w3.org/1999/xlink", "href")))
            };
            let Some(path) = src
                .and_then(|s| entries.resolve(key, s))
                .filter(|p| manifest.contains(p))
            else {
                continue;
            };
            if nodes.len() >= 32768 {
                return Vec::new();
            }
            let raster = cache.entry(path).or_insert_with(|| {
                let len = z.by_name(path).ok()?.size();
                budget = budget.checked_sub(len)?;
                let data = crate::archive::read(z, path).ok()?;
                crate::images::Raster::inspect(&data).ok()
            });
            if raster.is_none() && !crate::archive::raster(path) {
                continue;
            }
            let is_inline = raster.as_ref().is_some_and(|r| {
                matches!(
                    crate::images::classify(node, r, fixed),
                    "inline" | "glyph" | "formula" | "note-icon"
                )
            });
            html.push_str(&format!(r#"<img src="{}.png"/>"#, nodes.len()));
            inline.push(is_inline);
            nodes.push(node.range().start);
        }
    }
    if nodes.is_empty() {
        return Vec::new();
    }
    html.push_str(&source[cursor..body.range().end]);
    let nodes_len = nodes.len();
    let clean = ps_reader_host::sanitize_images(&html, move |src| {
        let i = src.strip_suffix(".png")?.parse::<usize>().ok()?;
        (i < nodes_len).then(|| format!("psimg:{i}"))
    });
    let segments =
        ps_reader_host::classified_lines(&clean, |_, i| inline.get(i).copied().unwrap_or(false));
    if !segments.lines.iter().map(|l| &l.0).eq(lines.iter()) {
        return Vec::new();
    }
    segments
        .slots
        .into_iter()
        .filter_map(|slot| {
            let start = *nodes.get(slot.image)?;
            (slot.paragraph < lines.len()).then_some((start, slot))
        })
        .collect()
}

pub(super) struct Publisher<'a> {
    fonts: Fonts<'a>,
    manifest: HashSet<&'a str>,
    sheets: HashSet<&'a str>,
    ids: HashMap<String, String>,
    styles: V,
    css_budget: usize,
    data_budget: usize,
}
impl<'a> Publisher<'a> {
    pub fn new(doc: &Document, opf: &str, entries: &Entries<'a>) -> Self {
        let mut fonts = Fonts::default();
        let mut sheets = HashSet::new();
        let mut manifest = HashSet::new();
        for n in doc.descendants().filter(|n| {
            n.has_tag_name("item") && n.parent().is_some_and(|p| p.has_tag_name("manifest"))
        }) {
            let Some(path) = n.attribute("href").and_then(|s| entries.resolve(opf, s)) else {
                continue;
            };
            if n.attribute("id").is_some_and(|s| !s.is_empty()) {
                manifest.insert(path);
            }
            match n
                .attribute("media-type")
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str()
            {
                "text/css" => {
                    sheets.insert(path);
                }
                "font/ttf"
                | "font/otf"
                | "font/woff"
                | "font/woff2"
                | "application/font-sfnt"
                | "application/vnd.ms-opentype"
                | "application/x-font-ttf"
                | "application/x-font-opentype"
                | "application/font-woff"
                | "application/octet-stream" => {
                    fonts.allowed.insert(path);
                }
                _ => {}
            }
        }
        Self {
            fonts,
            sheets,
            manifest,
            ids: HashMap::new(),
            styles: json!({}),
            css_budget: 128 << 20,
            data_budget: 32 << 20,
        }
    }
    fn intern_semantic(&mut self) -> Option<String> {
        if self.styles["semantic"].is_null() {
            if self.styles.as_object()?.len() >= 4096 {
                return None;
            }
            self.styles["semantic"] = json!({});
        }
        Some("semantic".into())
    }
    fn intern(&mut self, mut style: V) -> Option<String> {
        let obj = style.as_object_mut()?;
        obj.retain(|key, _| !key.starts_with('_'));
        if obj.is_empty() {
            return None;
        }
        let key = style.to_string();
        if let Some(id) = self.ids.get(&key) {
            return Some(id.clone());
        }
        if self.styles.as_object()?.len() >= 4096 {
            return None;
        }
        let id = format!("s{}", self.ids.len());
        self.ids.insert(key, id.clone());
        self.styles[&id] = style;
        Some(id)
    }
    pub fn chapter(
        &mut self,
        z: &mut ZipArchive<&mut File>,
        entries: &Entries<'a>,
        body: Node,
        key: &str,
        lines: &[String],
        fixed: bool,
    ) -> Option<(String, bool)> {
        self.chapter_with_slots(z, entries, body, key, lines, fixed, None)
    }

    // Callers with the original segmentation can bind source range starts
    // directly, avoiding any second read of rasters.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn chapter_with_slots(
        &mut self,
        z: &mut ZipArchive<&mut File>,
        entries: &Entries<'a>,
        body: Node,
        key: &str,
        lines: &[String],
        fixed: bool,
        bindings: Option<&HashMap<usize, &ps_reader_host::ImageSlot>>,
    ) -> Option<(String, bool)> {
        let root = body.document().root_element();
        let canvas = fixed.then(|| viewport(root)).flatten();
        if lines.len() > 65536 || body.range().len() > 8 << 20 || self.data_budget == 0 {
            return None;
        }
        let replay = bindings
            .is_none()
            .then(|| replay_slots(body, lines, fixed, z, entries, key, &self.manifest));
        let borrowed = replay
            .as_ref()
            .map(|slots| slots.iter().map(|(start, slot)| (*start, slot)).collect());
        let slots = bindings.or(borrowed.as_ref())?;
        let sheet = Sheet::load_publisher(
            root,
            key,
            entries,
            z,
            &mut self.fonts,
            &self.sheets,
            &mut self.css_budget,
        );
        self.layout(body, lines, fixed, canvas, sheet, slots)
    }

    fn layout(
        &mut self,
        body: Node,
        lines: &[String],
        fixed: bool,
        canvas: Option<V>,
        mut sheet: Sheet,
        slots: &HashMap<usize, &ps_reader_host::ImageSlot>,
    ) -> Option<(String, bool)> {
        let root = body.document().root_element();
        let mut paragraphs = json!({});
        let mut images = json!({});
        let mut groups = Groups::default();
        let mut document_role = "body";
        let mut blocks = Vec::<(usize, V)>::new();
        let mut positions = Positions::default();
        let mut stack = Vec::new();
        // Carry the preceding stored character with each UTF-16 offset.
        // This keeps verse alignment linear even for very long single lines.
        let verified = aligned(body, lines)?;
        let mut source_offset = 0;
        let mut chars = verified
            .iter()
            .flat_map(|&(mut pos, i)| {
                let mut offset = 0;
                let mut after_break = false;
                lines[i].chars().filter_map(move |c| {
                    let at = offset;
                    offset += c.len_utf16();
                    let has_break = after_break;
                    after_break = c == '\n' || has_break && c.is_whitespace();
                    if c.is_whitespace() {
                        return None;
                    }
                    let start = pos;
                    pos += c.len_utf8();
                    Some((start, i, at, has_break))
                })
            })
            .peekable();
        let mut current = None;
        let mut pending = false;
        let mut records = 0usize;
        let mut base = json!({});
        if root != body {
            base = sheet.compute_publisher(root, &base, &self.fonts)?
        }
        let mut skip = None;
        for n in body.descendants() {
            if skip.is_some_and(|end| n.range().start < end) {
                continue;
            }
            while stack
                .last()
                .is_some_and(|(end, _, _, _)| *end <= n.range().start)
            {
                stack.pop();
            }
            while groups
                .active
                .last()
                .is_some_and(|(end, _)| *end <= n.range().start)
            {
                groups.active.pop();
            }
            while blocks
                .last()
                .is_some_and(|(end, _)| *end <= n.range().start)
            {
                blocks.pop();
            }
            if stack.len() > 64 || records > 32768 {
                return None;
            }
            if n.is_element() {
                let tag = n.tag_name().name();
                if excluded(tag) {
                    skip = Some(n.range().end);
                    continue;
                }
                let parent = stack.last().map_or(&base, |(_, v, _, _)| v);
                let mut style = sheet.compute_publisher(n, parent, &self.fonts)?;
                let kind = groups.classify(n, &mut style);
                let is_group = kind.is_some();
                // Only document-level containers (<body> itself) may set documentRole so
                // a local <section class="epigraph"> never leaks onto trailing prose.
                if document_role == "body" && n == body {
                    document_role = match crate::publisher_styles::role(n) {
                        Some(r @ ("toc" | "title_page" | "copyright" | "epigraph")) => r,
                        Some("footnote") => "notes",
                        _ => n
                            .attribute(("http://www.idpf.org/2007/ops", "type"))
                            .unwrap_or("")
                            .split_ascii_whitespace()
                            .find(|v| matches!(*v, "frontmatter" | "backmatter"))
                            .unwrap_or("body"),
                    };
                }
                if let Some(kind) = kind {
                    groups.open(n, kind, self.intern(style.clone()));
                }
                let id = if is_group {
                    None
                } else {
                    self.intern(style.clone())
                };
                let block = if is_group || text_block(tag) || matches!(tag, "img" | "image") {
                    blocks.push((n.range().end, style.clone()));
                    id.clone()
                } else {
                    stack
                        .last()
                        .and_then(|(_, _, v, _): &(_, _, Option<String>, _)| v.clone())
                };
                if matches!(tag, "img" | "image")
                    && let Some(slot) = slots.get(&n.range().start)
                    && let Some(line) = lines.get(slot.paragraph)
                {
                    let i = slot.paragraph;
                    let standalone = slot.offset_utf16.is_none() && line.is_empty();
                    let in_text = slot.offset_utf16.is_some()
                        && verified.binary_search_by_key(&i, |row| row.1).is_ok();
                    if standalone || in_text {
                        if let Some(id) = &id {
                            images[slot.occurrence.to_string()] = json!({"styleId":id,"paragraphIndex":i,"offsetUtf16":slot.offset_utf16});
                            if standalone {
                                paragraphs[i.to_string()]["styleId"] = json!(id);
                            }
                        }
                        if standalone {
                            groups.record(i, &mut paragraphs[i.to_string()]);
                            positions.record(
                                i,
                                stack
                                    .iter()
                                    .map(|(end, s, _, _)| (*end, s))
                                    .chain([(n.range().end, &style)]),
                            );
                        }
                    }
                }
                stack.push((n.range().end, style, block, id));
                continue;
            }
            if !n.is_text() {
                continue;
            }
            let (_, style, block, _) = stack.last()?;
            let block_style = blocks.last().map_or(&base, |(_, v)| v);
            let semantic = n.ancestors().find_map(|a| {
                Some(match a.tag_name().name() {
                    v @ ("em" | "i" | "cite" | "dfn" | "strong" | "small" | "code" | "sup"
                    | "sub") => v,
                    "b" => "strong",
                    "strike" | "s" | "del" => "strike",
                    _ => return None,
                })
            });
            let mut diff = style.clone();
            diff.as_object_mut()?
                .retain(|k, v| !k.starts_with('_') && block_style[k] != *v);
            if let Some(size) = diff["relativeFontSize"].as_f64() {
                diff["relativeFontSize"] = json!(
                    (size / block_style["relativeFontSize"].as_f64().unwrap_or(1.)).clamp(0.5, 3.)
                );
            }
            let id = if semantic.is_some() && diff == json!({}) {
                self.intern_semantic()
            } else {
                self.intern(diff)
            };
            let preserve = matches!(
                style["whiteSpace"].as_str(),
                Some("pre-wrap" | "pre-line" | "pre")
            );
            let mut run = None;
            let mut recorded = None;
            for c in n.text()?.chars() {
                if c.is_whitespace() {
                    if preserve && c == '\n' {
                        pending = true;
                        run = None
                    }
                    continue;
                }
                let start = source_offset;
                source_offset += c.len_utf8();
                let Some((_, i, offset, has_break)) = chars.next_if(|row| row.0 == start) else {
                    pending = false;
                    run = None;
                    continue;
                };
                if canvas.is_some() && recorded != Some(i) {
                    positions.record(i, stack.iter().map(|(end, s, _, _)| (*end, s)));
                    recorded = Some(i);
                }
                if current != Some(i) {
                    current = Some(i);
                    pending = false;
                    run = None;
                    let mut p = json!({"styleId":block,"runs":[],"breaks":[]});
                    if let Some(r) = block_style["semanticRole"].as_str() {
                        p["role"] = json!(r);
                    }
                    if let Some(level) = block_style["headingLevel"].as_u64() {
                        p["headingLevel"] = json!(level);
                    }
                    groups.record(i, &mut p);
                    paragraphs[i.to_string()] = p;
                }
                if pending {
                    if !has_break {
                        paragraphs[i.to_string()]["breaks"]
                            .as_array_mut()?
                            .push(json!(offset));
                        records += 1
                    }
                    pending = false;
                }
                if let Some(id) = &id {
                    let runs = paragraphs[i.to_string()]["runs"].as_array_mut()?;
                    if run.is_none() {
                        if runs.len() >= 2048 {
                            return None;
                        }
                        let mut data = json!({"start":offset,"styleId":id});
                        if let Some(s) = semantic {
                            data["semantic"] = json!(s);
                        }
                        runs.push(data);
                        records += 1;
                        run = Some(());
                    }
                    runs.last_mut()?["end"] = json!(offset + c.len_utf16());
                }
                if records > 32768 {
                    return None;
                }
            }
        }
        let mut layout = positions.finish(canvas, &mut paragraphs, lines.len());
        paragraphs.as_object_mut()?.retain(|_, v| {
            !v["styleId"].is_null()
                || !v["groupId"].is_null()
                || !v["role"].is_null()
                || !v["box"].is_null()
                || ["runs", "breaks"]
                    .iter()
                    .any(|k| v[k].as_array().is_some_and(|a| !a.is_empty()))
        });
        groups.data.retain(|g| !g["start"].is_null());
        layout["presentation"] = json!(if !fixed {
            "reflowable"
        } else if layout["canvas"].is_null() && layout["fixedFlow"].is_null() {
            "fixed_fallback"
        } else {
            "fixed"
        });
        layout["documentRole"] = json!(document_role);
        let styled = !groups.data.is_empty()
            || !images.as_object()?.is_empty()
            || !paragraphs.as_object()?.is_empty()
            || !layout["fixedFlow"].is_null()
            || !layout["canvas"].is_null();
        if !images.as_object()?.is_empty() {
            layout["images"] = images;
        }
        layout["groups"] = json!(groups.data);
        layout["paragraphs"] = paragraphs;
        let data = layout.to_string();
        if data.len() > 4 << 20 || data.len() > self.data_budget {
            return None;
        }
        self.data_budget -= data.len();
        Some((data, styled))
    }
    pub fn finish(self, has_styles: bool, incomplete: bool) -> Presentation {
        let fonts: Vec<_> = self
            .fonts
            .resources
            .into_iter()
            .take(crate::publisher_fonts::MAX_FONTS)
            .map(|(path, digest)| (path.to_owned(), digest))
            .collect();
        let refs = (0..fonts.len())
            .map(|i| format!("f{i}"))
            .collect::<Vec<_>>();
        let flow = if incomplete {
            "partial_unavailable"
        } else if has_styles {
            "restored"
        } else {
            "no_styles"
        };
        let mut manifest = json!({
            "_flow":flow, "_inline":EPUB_CONTENT_VERSION, "_classifier":EPUB_CLASSIFIER_VERSION,
            "version":1, "styles":self.styles, "fontRefs":refs
        });
        if !self.fonts.descriptors.is_empty() {
            manifest["fontDescriptors"] = json!(self.fonts.descriptors);
        }
        Presentation {
            fonts,
            manifest: manifest.to_string(),
        }
    }
}

pub(super) struct Presentation {
    fonts: Vec<(String, String)>,
    manifest: String,
}
impl Presentation {
    pub fn save(&self, sink: &Sink) -> Result<()> {
        sink.db
            .execute("DELETE FROM publisher_fonts WHERE book_id=?", [sink.id])?;
        for (i, (path, digest)) in self.fonts.iter().enumerate() {
            sink.db.execute(
                "INSERT INTO publisher_fonts VALUES(?,?,?,?)",
                params![sink.id, format!("f{i}"), path, digest],
            )?;
        }
        sink.db.execute(
            "INSERT OR REPLACE INTO publisher_books VALUES(?,1,?)",
            params![sink.id, self.manifest],
        )?;
        Ok(())
    }
}

// A source element owns one rectangle, even when its contents span several
// stored paragraphs. Nested, fragmented or mixed coordinate systems reflow.
#[derive(Default)]
struct Positions {
    owners: BTreeMap<usize, usize>,
    boxes: HashMap<usize, V>,
    complex: bool,
}
impl Positions {
    fn record<'s>(&mut self, index: usize, stack: impl Iterator<Item = (usize, &'s V)>) {
        let mut boxes = stack.filter(|(_, style)| !style["_box"].is_null());
        let (owner, rect) = if let Some((end, style)) = boxes.next() {
            self.complex |= boxes.next().is_some();
            (end, &style["_box"])
        } else {
            (0, &V::Null)
        };
        self.complex |= self
            .owners
            .insert(index, owner)
            .is_some_and(|prev| prev != owner);
        if owner != 0 {
            self.boxes.entry(owner).or_insert_with(|| rect.clone());
        }
    }

    fn finish(self, canvas: Option<V>, paragraphs: &mut V, count: usize) -> V {
        let Some(canvas) = canvas else {
            return json!({});
        };
        if self.complex || self.owners.len() != count || self.owners.values().any(|&v| v == 0) {
            return json!({});
        }
        let mut groups = Vec::<V>::new();
        let mut last = None;
        for (index, owner) in self.owners {
            if last == Some(owner) {
                groups.last_mut().unwrap()["endExclusive"] = json!(index + 1);
            } else {
                groups.push(json!({"start":index,"endExclusive":index+1,"box":self.boxes[&owner]}));
                last = Some(owner);
            }
        }
        if groups.len() != self.boxes.len() {
            return json!({});
        }
        if groups.len() != count {
            // Older readers see plain flow, never an absolute first paragraph
            // superimposed on its unpositioned siblings.
            return json!({"fixedFlow":{"canvas":canvas,"containers":groups}});
        }
        for group in groups {
            paragraphs[group["start"].to_string()]["box"] = group["box"].clone();
        }
        json!({"canvas":canvas})
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn publisher() -> Publisher<'static> {
        Publisher {
            fonts: Fonts::default(),
            manifest: HashSet::new(),
            sheets: HashSet::new(),
            ids: HashMap::new(),
            styles: json!({}),
            css_budget: 1024,
            data_budget: 1 << 20,
        }
    }

    fn render(xml: &str, lines: &[&str]) -> (V, V) {
        let doc = Document::parse(xml).unwrap();
        let mut book = publisher();
        let rows: Vec<_> = lines.iter().map(|s| s.to_string()).collect();
        let (layout, _) = book
            .layout(
                doc.root_element(),
                &rows,
                false,
                None,
                Sheet::default(),
                &HashMap::new(),
            )
            .unwrap();
        (serde_json::from_str(&layout).unwrap(), book.styles)
    }

    #[test]
    fn mismatch_splits_groups_without_moving_utf16_anchors() {
        let (layout, _) = render(
            r#"<body><section class="letter"><blockquote><p><b>A</b></p><p>B</p><p>𠮷<i>C</i></p></blockquote></section></body>"#,
            &["A", "B※", "𠮷 C"],
        );
        let rows = &layout["paragraphs"];
        assert_eq!(rows["0"]["runs"][0]["end"], 1);
        assert!(rows["1"].is_null());
        assert_eq!(rows["2"]["runs"][0]["start"], 3);
        assert_eq!(rows["2"]["runs"][0]["end"], 4);
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 4);
        for (pair, i) in groups.as_chunks::<2>().0.iter().zip([0, 2]) {
            assert_eq!(pair[0]["kind"], "letter");
            assert_eq!(pair[1]["kind"], "quote");
            assert_eq!(pair[1]["parentId"], pair[0]["id"]);
            assert_eq!(pair[1]["start"], i);
            assert_eq!(pair[0]["endExclusive"], i + 1);
        }
    }

    #[test]
    fn printed_contents_uses_navigation_without_quote_or_annotation_rules() {
        let (layout, styles) = render(
            r##"<body><p>Table of <b>Contents</b></p>
            <blockquote style="border-left:2px solid;white-space:nowrap">
                <p class="quote"><a href="one.xhtml" style="border-bottom:1px dashed">One</a></p>
                <div class="box"><p class="note"><a href="#fn2">Two</a></p></div>
            </blockquote></body>"##,
            &["Table of Contents", "One", "Two"],
        );
        assert_eq!(layout["documentRole"], "toc");
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["kind"], "toc");
        assert_eq!(groups[0]["endExclusive"], 3);
        for row in ["1", "2"] {
            assert_eq!(layout["paragraphs"][row]["role"], "toc");
        }
        for s in styles.as_object().unwrap().values() {
            assert!(s["borderLeft"].is_null() && s["borderBottom"].is_null());
            assert_ne!(s["whiteSpace"], "nowrap");
            assert!(!matches!(
                s["semanticRole"].as_str(),
                Some("quote" | "footnote")
            ));
        }
    }

    #[test]
    fn local_contents_does_not_own_later_quotes_or_prose() {
        let (layout, _) = render(
            r#"<body><h1>目錄</h1><blockquote><p><a href="a.xhtml">甲</a></p></blockquote>
               <p>正文</p><blockquote><p>引文</p></blockquote></body>"#,
            &["目錄", "甲", "正文", "引文"],
        );
        assert_eq!(layout["documentRole"], "body");
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0]["kind"], "toc");
        assert_eq!(groups[0]["endExclusive"], 2);
        assert!(layout["paragraphs"]["2"]["groupId"].is_null());
        assert_eq!(groups[1]["kind"], "quote");
        assert_eq!(layout["paragraphs"]["3"]["role"], "quote");
    }

    #[test]
    fn only_an_individual_note_owns_its_continuation() {
        for attr in [
            "id='fn1'",
            "role='doc-footnote'",
            "e:type='endnote'",
            "e:type='rearnote'",
        ] {
            let xml = format!(
                "<body xmlns:e='http://www.idpf.org/2007/ops'><div class='notes'>
                 <aside {attr}><p>A</p><p>B</p></aside><p>C</p><p>D</p></div></body>"
            );
            let (layout, _) = render(&xml, &["A", "B", "C", "D"]);
            let rows = &layout["paragraphs"];
            let groups = layout["groups"].as_array().unwrap();
            assert_eq!(groups.len(), 1, "{attr}");
            assert_eq!(groups[0]["kind"], "notes");
            assert_eq!(groups[0]["endExclusive"], 2);
            for row in ["0", "1"] {
                assert_eq!(rows[row]["role"], "footnote");
                assert_eq!(rows[row]["groupId"], groups[0]["id"]);
            }
            for row in ["2", "3"] {
                assert!(rows[row]["role"].is_null() && rows[row]["groupId"].is_null());
            }
        }
    }

    #[test]
    fn nested_borders_belong_to_the_aside_only() {
        let (layout, styles) = render(
            r#"<body><aside style="border:2px solid"><div class="box" style="border:1px solid;font-style:italic"><p>A</p><p>B</p></div></aside><p>C</p></body>"#,
            &["A", "B", "C"],
        );
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        let group = &groups[0];
        assert_eq!(group["kind"], "aside");
        assert_eq!(group["endExclusive"], 2);
        assert_eq!(
            styles[group["styleId"].as_str().unwrap()]["borderLeft"]["width"],
            2.
        );
        for row in ["0", "1"] {
            let p = &layout["paragraphs"][row];
            assert_eq!(p["groupId"], group["id"]);
            assert!(p["role"].is_null());
            let child = &styles[p["styleId"].as_str().unwrap()];
            assert!(child["semanticRole"].is_null());
            assert!(child["borderLeft"].is_null());
            assert_eq!(child["fontStyle"], "italic");
        }
        assert!(layout["paragraphs"]["2"]["groupId"].is_null());
    }

    #[test]
    fn spacing_and_border_resets_do_not_frame_a_callout_or_its_quote() {
        let (layout, styles) = render(
            r#"<body><section style="padding:1em;margin:1em;break-inside:avoid">
                <div style="border:none;border-radius:2px"><p>A</p></div>
                <aside class="callout" style="padding:1em"><p>B</p>
                    <blockquote><p>C</p></blockquote>
                </aside>
                <div style="border:0 solid;margin-top:2em"><p>D</p></div>
            </section></body>"#,
            &["A", "B", "C", "D"],
        );
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        let callout = &groups[0];
        assert_eq!(callout["kind"], "callout");
        assert_eq!(callout["start"], 1);
        assert_eq!(callout["endExclusive"], 3);
        assert_eq!(
            styles[callout["styleId"].as_str().unwrap()]["paddingLeft"],
            1.
        );
        assert_eq!(groups[1]["kind"], "quote");
        assert_eq!(groups[1]["parentId"], callout["id"]);
        assert!(layout["paragraphs"]["1"]["role"].is_null());
        assert_eq!(layout["paragraphs"]["2"]["role"], "quote");
    }

    #[test]
    fn notes_share_one_rule_across_decorated_wrappers_and_items() {
        let (layout, styles) = render(
            r#"<body xmlns:epub="http://www.idpf.org/2007/ops">
                <section epub:type="endnotes" style="border:3px double;background-color:#ddd">
                    <aside role="doc-footnote" style="border:1px solid">
                        <div class="box" style="font-style:italic;border:1px solid">
                            <p style="border:1px solid;background-color:#ddd">A</p>
                        </div>
                    </aside>
                    <aside><p class="note-text">B</p></aside>
                </section>
                <aside><p>C</p></aside>
            </body>"#,
            &["A", "B", "C"],
        );
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        let notes = &groups[0];
        assert_eq!(notes["kind"], "notes");
        assert_eq!(notes["endExclusive"], 2);
        let owner = &styles[notes["styleId"].as_str().unwrap()];
        assert_eq!(owner["borderTop"], json!({"width":1,"style":"solid"}));
        assert!(owner["borderRight"].is_null() && owner["borderBottom"].is_null());
        assert!(owner["borderLeft"].is_null() && owner["backgroundColor"].is_null());
        for row in ["0", "1"] {
            let p = &layout["paragraphs"][row];
            assert_eq!(p["groupId"], notes["id"]);
            assert_eq!(p["role"], "footnote");
            let child = &styles[p["styleId"].as_str().unwrap()];
            assert!(child["borderTop"].is_null() && child["backgroundColor"].is_null());
        }
        assert_eq!(groups[1]["kind"], "aside");
        assert_eq!(groups[1]["start"], 2);
    }

    #[test]
    fn only_explicit_note_children_can_replace_a_decorative_wrapper() {
        let (layout, styles) = render(
            r#"<body>
                <div style="border:2px solid">
                    <aside role="doc-footnote"><p>A</p></aside>
                    <aside role="doc-footnote"><p>B</p></aside>
                </div>
                <div class="pull-quote">C<aside role="doc-footnote">D</aside></div>
            </body>"#,
            &["A", "B", "C", "D"],
        );
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 3);
        assert_eq!(groups[0]["kind"], "notes");
        assert_eq!(groups[0]["endExclusive"], 2);
        assert_eq!(
            styles[groups[0]["styleId"].as_str().unwrap()]["borderTop"]["width"],
            1
        );
        assert_eq!(groups[1]["kind"], "callout");
        assert!(layout["paragraphs"]["2"]["role"].is_null());
        assert_eq!(groups[2]["kind"], "notes");
        assert_eq!(groups[2]["parentId"], groups[1]["id"]);
        assert_eq!(groups[2]["start"], 3);
    }

    #[test]
    fn ordinary_div_owns_one_box_and_children_keep_inherited_type() {
        let (layout, styles) = render(
            r#"<body><div style="border:2px solid;padding:1em;margin-inline:2em;font-style:italic"><p>A</p><p>B</p></div></body>"#,
            &["A", "B"],
        );
        let group = &layout["groups"][0];
        assert_eq!(group["kind"], "box");
        assert_eq!(group["endExclusive"], 2);
        let owner = &styles[group["styleId"].as_str().unwrap()];
        assert_eq!(owner["borderLeft"]["width"], 2.);
        assert_eq!(owner["paddingRight"], 1.);
        assert_eq!(owner["marginLeft"], 2.);
        for row in ["0", "1"] {
            let p = &layout["paragraphs"][row];
            assert_eq!(p["groupId"], group["id"]);
            let child = &styles[p["styleId"].as_str().unwrap()];
            assert!(
                child["marginLeft"].is_null()
                    && child["paddingRight"].is_null()
                    && child["borderLeft"].is_null()
            );
            assert_eq!(child["fontStyle"], "italic");
        }
    }

    #[test]
    fn alignment_handles_merged_rows_extra_nodes_and_empty_lines() {
        let doc = Document::parse("<body><p>甲</p><p>乙</p><p>丙</p></body>").unwrap();
        let body = doc.root_element();
        assert_eq!(
            aligned(body, &["甲乙".into(), "".into(), "丙".into()]).unwrap(),
            vec![(0, 0), (6, 2)]
        );
        assert_eq!(
            aligned(body, &["甲".into(), "丙".into()]).unwrap(),
            vec![(0, 0), (6, 1)]
        );
        assert!(aligned(body, &["?".into()]).unwrap().is_empty());
    }

    #[test]
    fn merged_ranges_survive_an_unrelated_mismatch() {
        let doc = Document::parse("<body><p>A</p><p>B</p><p>X</p><p>CD</p></body>").unwrap();
        let rows = ["AB".into(), "bad".into(), "C".into(), "D".into()];
        assert_eq!(
            aligned(doc.root_element(), &rows).unwrap(),
            vec![(0, 0), (3, 2), (4, 3)]
        );
    }

    #[test]
    fn manifest_uses_inline_five_and_at_most_128_font_refs() {
        let mut book = publisher();
        book.fonts.resources = vec![("dummy", String::new()); 129];
        let result = book.finish(true, false);
        let manifest: V = serde_json::from_str(&result.manifest).unwrap();
        assert_eq!(manifest["_inline"], 5);
        assert_eq!(result.fonts.len(), 128);
        assert_eq!(manifest["fontRefs"][127], "f127");
        assert!(manifest["fontRefs"][128].is_null());
    }

    #[test]
    fn repeated_image_source_binds_by_slot_not_by_empty_row_order() {
        let doc = Document::parse(r#"<body><p>A<img style="height:1em"/>B</p><figure><img style="display:block"/></figure></body>"#).unwrap();
        let segments = ps_reader_host::classified_lines(
            r#"<p>A<img src="psimg:0">B</p><p><img src="psimg:0"></p>"#,
            |occurrence, _| occurrence == 0,
        );
        let lines: Vec<_> = segments.lines.into_iter().map(|l| l.0).collect();
        let first = segments.slots[0].occurrence.to_string();
        let second = segments.slots[1].occurrence.to_string();
        let block = segments.slots[1].paragraph;
        let slots = doc
            .descendants()
            .filter(|n| n.has_tag_name("img"))
            .map(|n| n.range().start)
            .zip(&segments.slots)
            .collect();
        let mut book = publisher();
        let (layout, _) = book
            .layout(
                doc.root_element(),
                &lines,
                false,
                None,
                Sheet::default(),
                &slots,
            )
            .unwrap();
        let data: V = serde_json::from_str(&layout).unwrap();
        let images = &data["images"];
        assert_eq!(images[&first]["offsetUtf16"], 1);
        assert_eq!(
            book.styles[images[&first]["styleId"].as_str().unwrap()]["imageHeightEm"],
            1.
        );
        assert_eq!(images[&second]["paragraphIndex"], block);
        assert_eq!(data["groups"][0]["start"], block);
        assert_eq!(
            data["paragraphs"][block.to_string()]["styleId"],
            images[&second]["styleId"]
        );
    }
}
