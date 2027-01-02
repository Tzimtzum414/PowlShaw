//! EPUB references belong to the source spine. Resolve their destination documents
//! only after the final paragraph text (including any image slots) is known.
use super::{Sink, archive};
use anyhow::Result;
use percent_encoding::percent_decode_str;
use roxmltree::Node;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::ops::Range;
use zip::ZipArchive;

const OPS: &str = "http://www.idpf.org/2007/ops";
const MAX_REFERENCES: usize = 8192;
// Unicode scalars, matching Definition::new. Keep one extra scalar during
// extraction so even a cut between paragraphs persists as truncated=true.
const MAX_BODY: usize = 256 * 1024;

fn tokens<'a>(node: Node<'a, '_>) -> impl Iterator<Item = &'a str> {
    [
        node.attribute((OPS, "type")),
        node.attribute("role"),
        node.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_ascii_whitespace)
    // Preserve structural tokens for the document scan. Also expose the
    // resolver's canonical source hints before it constructs preview metadata.
    .flat_map(|s| {
        let hint = match s {
            "indexref" | "index-ref" | "index-reference" | "doc-indexref" => {
                Some("index_reference")
            }
            "pageref" | "page-reference" | "doc-pageref" | "doc-page-reference" => {
                Some("page_reference")
            }
            _ => None,
        };
        std::iter::once(s).chain(hint)
    })
}

mod lexicon;
mod markers;
use crate::publisher_styles::{heading_level, role};
use std::{collections::BTreeMap, rc::Rc};

pub(super) fn identifier<'a>(n: Node<'a, '_>) -> Option<&'a str> {
    n.attribute("id")
        .or_else(|| n.attribute(("http://www.w3.org/XML/1998/namespace", "id")))
        .or_else(|| n.attribute("name"))
}
const INDEX_REFERENCE: &str = "index_reference";
const PAGE_REFERENCE: &str = "page_reference";
const CROSS_REFERENCE: &str = "cross_reference";

// The same vocabulary occurs on sources, destinations and grouping elements.
// Keep the direction until we know whether we're inspecting a link or its target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Semantic {
    Navigation(&'static str),
    Reference(&'static str),
    Definition(&'static str),
    Group(&'static str),
    PageBreak,
}

fn unprefixed(word: &str) -> &str {
    let token = word.trim_start_matches("doc-");
    [
        "kindle", "duokan", "calibre", "ibooks", "kobo", "weread", "wechat", "ireader", "zhangyue",
        "pandoc", "mso",
    ]
    .into_iter()
    .find_map(|vendor| token.strip_prefix(vendor))
    .unwrap_or(token)
    .trim_start_matches(['-', '_'])
}

fn semantic_token(word: &str) -> Option<Semantic> {
    use Semantic::*;
    Some(match unprefixed(&word.to_ascii_lowercase()) {
        "toc" | "mulu" | "contents" | "table-of-contents" | "toc-item" | "tocentry"
        | "toc-list" => Navigation("toc"),
        "landmarks" | "navigation" => Navigation("nav"),
        "chapterref" | "chapter-ref" | "chapter-reference" | "chapter-link" | "chapter-nav"
        | "chapter_nav" | "titleref" | "title-ref" | "title-link" => Navigation("chapter_nav"),
        "index" | "index-entry" | "index-list" => Group(INDEX_REFERENCE),
        "indexref" | "index-ref" | "index-reference" | "index_reference" | "index-locator" => {
            Reference(INDEX_REFERENCE)
        }
        "page-list" | "pagelist" => Group(PAGE_REFERENCE),
        "pageref" | "page-ref" | "page-reference" | "page_reference" => Reference(PAGE_REFERENCE),
        "pagebreak" | "page-break" => PageBreak,
        "xref" | "crossref" | "cross-ref" | "cross-reference" | "cross_reference" => {
            Reference(CROSS_REFERENCE)
        }
        "backlink" | "footnote-back" | "footnote-backref" | "backref" => Reference("backlink"),
        "glossref" | "glossary-ref" => Reference("glossary"),
        "glossdef" | "glossary" | "glossterm" => Definition("glossary"),
        "biblioref" | "citation" | "cite" => Reference("citation"),
        "biblioentry" | "bibliography" => Definition("citation"),
        "annoref" | "annotation-ref" => Reference("annotation"),
        "annotation" => Definition("annotation"),
        "endnoteref" | "endnote-ref" | "endnote-reference" | "endnotereference"
        | "endnote-link" | "ednref" | "rearnoteref" => Reference("endnote"),
        "endnote" | "endnotes" | "rearnote" | "rearnotes" | "endnotetext" | "endnote-content"
        | "endnote-item" => Definition("endnote"),
        "noteref" | "footnote-ref" | "footnote-link" | "note-link" | "footnotemark"
        | "footnotereference" | "fnref" | "ftnref" | "note-ref" | "footnote-reference"
        | "footnote-anchor" | "zhushi-ref" | "zhushi-link" | "note-icon" => Reference("footnote"),
        "footnote" | "footnotes" | "notes" | "zhushi" | "footnote-item" | "footnote-content"
        | "zhushi-content" | "footnotetext" => Definition("footnote"),
        _ => return None,
    })
}

fn semantic(n: Node) -> Option<Semantic> {
    tokens(n)
        .filter_map(semantic_token)
        .min_by_key(|s| match s {
            Semantic::Reference(_) | Semantic::PageBreak => 0,
            Semantic::Group(_) | Semantic::Definition(_) => 1,
            Semantic::Navigation(_) => 2,
        })
}

fn kind(n: Node) -> Option<&'static str> {
    match semantic(n) {
        Some(Semantic::Navigation(_)) => None,
        Some(Semantic::PageBreak) => Some(PAGE_REFERENCE),
        Some(Semantic::Reference(k) | Semantic::Definition(k) | Semantic::Group(k)) => Some(k),
        None => note_pointer(n).or_else(|| {
            (n.has_tag_name("a") && n.has_attribute("href") && navigation(n).is_none())
                .then_some(CROSS_REFERENCE)
        }),
    }
}
fn conventional(id: &str) -> Option<&'static str> {
    let lower = id.to_ascii_lowercase();
    let s = lower.trim_start_matches(['_', '-']);
    for prefix in [
        "fn",
        "ftn",
        "edn",
        "footnote",
        "footnotetext",
        "endnote",
        "note",
        "zhu",
        "bib",
        "cite",
        "gloss",
        "n",
    ] {
        if let Some(num) = s.strip_prefix(prefix) {
            let num = num.trim_start_matches(['-', '_', ':', '.']);
            if !num.is_empty()
                && num.starts_with(|c: char| c.is_ascii_digit())
                && num
                    .chars()
                    .all(|c| c.is_ascii_digit() || matches!(c, '-' | '_' | '.'))
            {
                return Some(match prefix {
                    "edn" | "endnote" => "endnote",
                    "bib" | "cite" => "citation",
                    "gloss" => "glossary",
                    _ => "footnote",
                });
            }
        }
    }
    None
}
fn reference_id(id: &str) -> bool {
    let lower = id.to_ascii_lowercase();
    ["fnref", "ftnref", "ednref", "footnotemark"]
        .iter()
        .any(|s| {
            lower
                .trim_start_matches('_')
                .strip_prefix(s)
                .is_some_and(|v| {
                    v.trim_start_matches(['-', '_'])
                        .starts_with(|c: char| c.is_ascii_digit())
                })
        })
}
fn note_pointer(n: Node) -> Option<&'static str> {
    if let Some(id) = identifier(n).filter(|id| reference_id(id)) {
        return Some(
            if id
                .trim_start_matches('_')
                .to_ascii_lowercase()
                .starts_with("ednref")
            {
                "endnote"
            } else {
                "footnote"
            },
        );
    }
    let (path, fragment) = n.attribute("href")?.trim().split_once('#')?;
    if path.contains(':') || path.starts_with('/') {
        return None;
    }
    conventional(fragment).filter(|k| matches!(*k, "footnote" | "endnote"))
}

pub(super) fn noteref(n: Node) -> bool {
    if !matches!(
        n.tag_name().name(),
        "a" | "span" | "sup" | "img" | "image" | "i" | "b"
    ) {
        return false;
    }
    match semantic(n) {
        Some(Semantic::Reference("footnote" | "endnote" | "annotation")) => true,
        // Some publishers use the same singular class on a linked icon and
        // the corresponding aside. Never inherit a definition's class.
        Some(Semantic::Definition(_)) => {
            n.has_tag_name("a")
                && n.attribute("href").is_some_and(|s| !s.trim().is_empty())
                && tokens(n).any(|s| {
                    matches!(
                        unprefixed(&s.to_ascii_lowercase()),
                        "footnote" | "endnote" | "rearnote" | "annotation" | "zhushi"
                    )
                })
        }
        Some(_) => false,
        None => note_pointer(n).is_some(),
    }
}

fn navigation(n: Node) -> Option<&'static str> {
    match semantic(n) {
        Some(Semantic::Navigation(k)) => Some(k),
        None if n.has_tag_name("a")
            && tokens(n)
                .any(|s| s.eq_ignore_ascii_case("chapter") || s.eq_ignore_ascii_case("title")) =>
        {
            Some("chapter_nav")
        }
        _ => None,
    }
}

pub(super) fn is_toc_container(n: Node) -> bool {
    if n.has_tag_name("a") {
        return false;
    }
    if let Some(kind) = semantic(n) {
        return matches!(kind, Semantic::Navigation("toc" | "nav"));
    }
    let heading = match n.tag_name().name() {
        "nav" => n.children().find(|c| heading_level(*c).is_some()),
        "ol" | "ul" => n
            .prev_siblings()
            .skip(1)
            .find(Node::is_element)
            .filter(|h| heading_level(*h).is_some()),
        _ => None,
    };
    heading.is_some_and(|h| is_toc_heading(&short_text(h)))
}

pub(super) fn is_printed_pagebreak(n: Node) -> bool {
    identifier(n).is_some_and(|s| !s.trim().is_empty())
        && tokens(n).any(|s| semantic_token(s) == Some(Semantic::PageBreak))
}

pub(super) fn is_index_document_heading(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "index"
            | "general index"
            | "subject index"
            | "name index"
            | "author index"
            | "事項索引"
            | "术语索引"
            | "術語索引"
            | "index of names"
            | "索引"
            | "总索引"
            | "總索引"
            | "人名索引"
            | "主题索引"
            | "主題索引"
            | "名词索引"
            | "名詞索引"
    )
}

fn is_toc_heading(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "toc" | "contents" | "table of contents" | "目录" | "目錄" | "目次" | "总目录" | "總目錄"
    )
}

// Titles and badges can be split across inline formatting.
fn short_text(node: Node) -> String {
    node.descendants()
        .filter(|n| n.is_text() && !n.ancestors().any(excluded))
        .filter_map(|n| n.text())
        .flat_map(str::chars)
        .skip_while(|c| c.is_whitespace())
        .take(64)
        .collect()
}

fn toc_decoration(text: &str) -> bool {
    let s = text.trim();
    matches!(
        s,
        "正文" | "封面" | "版权" | "版權" | "版权页" | "版權頁" | "扉页" | "扉頁"
    ) || is_toc_heading(s)
        || !s.chars().any(char::is_alphanumeric)
        || s.chars().count() <= 16
            && (s.starts_with(['卷', '部', '篇'])
                || s.starts_with('第') && s.contains(['卷', '部', '篇', '辑', '輯']))
}

// A manifest nav item may include several lists, or even a whole chapter.
// A local TOC must not suppress the marker scan in the rest of that chapter.
fn document_kind(body: Node, title: &str, manifest_nav: bool) -> Option<&'static str> {
    let heading = body
        .descendants()
        .find(|n| heading_level(*n).is_some() && !n.ancestors().any(|a| a.has_tag_name("nav")))
        .map(short_text)
        .unwrap_or_default();
    if let Some(Semantic::Group(k)) = semantic(body) {
        return Some(k);
    }
    if is_index_document_heading(title) || is_index_document_heading(&heading) {
        return Some(INDEX_REFERENCE);
    }
    let opening = body.first_element_child().filter(|n| n.has_tag_name("p"));
    if !(manifest_nav
        || is_toc_container(body)
        || is_toc_heading(title)
        || is_toc_heading(&heading)
        || opening.is_some_and(|n| is_toc_heading(&short_text(n))))
    {
        return None;
    }
    let mut linked = false;
    let mut listed = 0;
    let mut other = 0;
    for n in body.descendants() {
        if n.is_element() {
            if !n.has_tag_name("a") && (note_role(n) || note_id(n)) {
                return None;
            }
            if n.has_tag_name("a") && n.has_attribute("href") && !n.ancestors().any(excluded) {
                linked = true;
            }
            continue;
        }
        if !n.is_text() {
            continue;
        }
        let Some(text) = n.text().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if n.ancestors()
            .any(|a| excluded(a) || heading_level(a).is_some())
        {
            continue;
        }
        if n.ancestors()
            .any(|a| a.has_tag_name("a") && a.has_attribute("href") || a.has_tag_name("li"))
        {
            listed += text.chars().count();
        } else if !toc_decoration(text) {
            // Even a very long embedded list cannot outweigh surrounding prose.
            if text.contains(['。', '！', '？'])
                || n.ancestors().any(|a| a.has_tag_name("aside"))
                || lexicon::scan_markers(text).next().is_some()
                || lexicon::is_notes_heading(text)
            {
                return None;
            }
            other += text.chars().count();
        }
    }
    (linked && other <= 24 && listed >= 3 * other).then_some("toc")
}

fn resolved_kind(
    r: &Resolved,
    source: Option<&'static str>,
    target: Option<&'static str>,
) -> &'static str {
    // A validated contents destination may also be an image, a heading named
    // "fn1", or the target of an unrelated annotation in another chapter.
    match (source, target) {
        (Some(k @ ("toc" | "nav" | "chapter_nav")), _) => k,
        _ if r.kind == "toc" => "toc",
        (Some(INDEX_REFERENCE), _) => "index",
        (Some("footnote"), Some("endnote")) => "endnote",
        (Some(k), _) => k,
        _ if matches!(r.kind, "nav" | "chapter_nav") => r.kind,
        _ if r.kind == "backlink" || backlink(&r.label) => "backlink",
        (None, Some(CROSS_REFERENCE)) => r.kind,
        (None, Some(k)) => k,
        _ if r.target.is_some()
            && (r.kind == "internal_link"
                || r.kind == CROSS_REFERENCE && !r.fragment.is_empty())
            && (!r.is_image_preview() || r.fragment.is_empty())
            && !r.label.starts_with("参见")
            && !r.label.starts_with("另见")
            && !r.label.starts_with("参照") =>
        {
            "nav"
        }
        _ => r.kind,
    }
}

fn link_kind(a: Node, document: Option<&'static str>) -> Option<&'static str> {
    // Some legacy contents pages mark even chapter anchors as noterefs.
    // Respect the closest structural list (including index and page lists).
    let region = a
        .ancestors()
        .take_while(|n| !n.has_tag_name("body"))
        .find_map(|n| match semantic(n) {
            Some(Semantic::Group(k)) => Some(k),
            _ => navigation(n).or_else(|| is_toc_container(n).then_some("toc")),
        })
        .or(document);
    if matches!(region, Some("toc" | "nav")) {
        return region;
    }
    for n in a.descendants().filter(|n| n.is_element()) {
        match semantic(n) {
            Some(Semantic::Reference(k) | Semantic::Group(k)) => return Some(k),
            Some(Semantic::PageBreak) => return Some(PAGE_REFERENCE),
            Some(Semantic::Definition(k))
                if n == a && (noteref(n) || matches!(k, "glossary" | "citation")) =>
            {
                return Some(k);
            }
            _ => {}
        }
    }
    for n in a.ancestors().skip(1) {
        match semantic(n) {
            Some(Semantic::Group(k)) => return Some(k),
            Some(Semantic::Reference(k @ (INDEX_REFERENCE | PAGE_REFERENCE))) => return Some(k),
            Some(Semantic::Reference(k))
                if matches!(n.tag_name().name(), "span" | "sup" | "i" | "b") =>
            {
                return Some(k);
            }
            _ => {}
        }
    }
    if matches!(document, Some(INDEX_REFERENCE | PAGE_REFERENCE)) {
        return document;
    }
    if a.attribute("rel").is_some_and(|s| {
        s.split_ascii_whitespace()
            .any(|r| matches!(r, "next" | "prev" | "chapter"))
    }) {
        return Some("chapter_nav");
    }
    region
}
fn backlink(s: &str) -> bool {
    matches!(
        s.trim(),
        "↑" | "↩" | "↩︎" | "返回" | "返回正文" | "回" | "返" | "return" | "back" | "↵"
    )
}
fn excluded(n: Node) -> bool {
    matches!(
        n.tag_name().name(),
        "head"
            | "script"
            | "style"
            | "iframe"
            | "object"
            | "template"
            | "svg"
            | "form"
            | "rt"
            | "rp"
            | "rtc"
            | "noscript"
    )
}

fn destination<'z>(
    doc: &'z str,
    href: &str,
    entries: &archive::Entries<'z>,
) -> Option<(&'z str, String)> {
    let href = href.trim();
    if href.is_empty() {
        return None;
    }
    let (path, fragment) = href.split_once('#').unwrap_or((href, ""));
    let fragment = percent_decode_str(fragment).decode_utf8().ok()?;
    if fragment.contains('#') || fragment.chars().any(char::is_control) {
        return None;
    }
    let target = if path.is_empty() {
        doc
    } else {
        let decoded = percent_decode_str(path).decode_utf8().ok()?;
        if decoded.contains(['?', '#', '\\', ':'])
            || decoded.chars().any(char::is_control)
            || (decoded != path
                && decoded.split('/').filter(|part| *part == "..").count()
                    > path.split('/').filter(|part| *part == "..").count())
        {
            return None;
        }
        // The archive resolver normalizes relative paths, including legitimate
        // sibling directories, and rejects absolute paths and escapes above root.
        entries.resolve(doc, path)?
    };
    Some((target, fragment.into_owned()))
}

mod resolve;
pub(super) use resolve::{Resolved, references};

// The resolver validates destinations, aligns image slots and recovers unlinked
// markers. Keep the source semantics separately: several links to one target
// can have different actions, even within the same paragraph.
#[derive(Default)]
pub(super) struct Notes<'z> {
    inner: resolve::Notes<'z>,
    manifest_nav: HashSet<usize>,
    sources: HashMap<(usize, usize, usize, bool), &'static str>,
    targets: HashMap<usize, HashMap<String, &'static str>>,
    self_links: HashMap<usize, HashSet<String>>,
}

impl<'z> Notes<'z> {
    pub(super) fn mark_toc(&mut self, chapter: usize) {
        self.manifest_nav.insert(chapter);
    }

    pub(super) fn collect(
        &mut self,
        chapter: usize,
        body: Node,
        links: Vec<resolve::Reference<'z>>,
        lines: &[String],
        slots: &[ps_reader_host::ImageSlot],
        title: &str,
    ) {
        let document = document_kind(body, title, self.manifest_nav.remove(&chapter));
        if document == Some("toc") {
            self.inner.mark_toc(chapter);
        }
        let mut anchors = Vec::new();
        let mut seen = HashSet::new();
        let mut image = 0;
        for n in body.descendants().filter(|n| n.is_element()) {
            if let Some(id) = identifier(n) {
                let unique = seen.insert(id);
                let target = match semantic(n) {
                    Some(Semantic::PageBreak) if is_printed_pagebreak(n) => Some(PAGE_REFERENCE),
                    Some(Semantic::Definition(k) | Semantic::Group(k)) => Some(k),
                    // An ambiguous reference needs the resolver's candidate list.
                    _ if !unique => Some(CROSS_REFERENCE),
                    _ if heading_level(n).is_some() => Some("chapter_nav"),
                    _ => None,
                };
                if let Some(k) = target {
                    self.targets
                        .entry(chapter)
                        .or_default()
                        .insert(id.to_owned(), k);
                }
            }
            if n.has_tag_name("a")
                && let Some(id) = identifier(n)
                && n.attribute("href").and_then(|s| s.strip_prefix('#')) == Some(id)
            {
                self.self_links
                    .entry(chapter)
                    .or_default()
                    .insert(id.to_owned());
            }
            if n.has_tag_name("a")
                && n.has_attribute("href")
                && !n.ancestors().any(excluded)
                && let Some(k) = link_kind(n, document)
            {
                let slot = n
                    .descendants()
                    .any(|d| matches!(d.tag_name().name(), "img" | "image"))
                    .then(|| slots.get(image))
                    .flatten();
                // A mixed chapter may embed real note references inside a
                // navigation block. Whole-document contents still take priority.
                let k = if document.is_none()
                    && matches!(k, "toc" | "nav")
                    && noteref(n)
                    && n.attribute("href").is_some_and(|href| {
                        href.split_once('#').is_some_and(|(_, id)| !id.is_empty())
                    }) {
                    kind(n).unwrap_or("footnote")
                } else {
                    k
                };
                anchors.push((n.range(), k, slot));
            }
            if matches!(n.tag_name().name(), "img" | "image") {
                image += 1;
            }
        }
        if !anchors.is_empty() {
            // Use exactly the resolver's alignment rule, including the legacy
            // ruby retry and point references immediately before visible text.
            for skip_ruby in [true, false] {
                let mut hints = HashMap::new();
                let mut iter = anchors.iter().peekable();
                let aligned = walk_text(body, lines, skip_ruby, |n, p, _, offset, _| {
                    let pos = n.range().start;
                    while let Some((range, k, slot)) = iter.next_if(|(r, _, _)| r.start <= pos) {
                        let point = !range.contains(&pos);
                        let (p, offset) = slot
                            .filter(|_| point)
                            .map_or((p, offset), |s| (s.paragraph, s.offset_utf16.unwrap_or(0)));
                        hints.insert((chapter, p, offset, point), *k);
                    }
                });
                if aligned {
                    for (_, k, slot) in iter {
                        let (p, offset) = slot.map_or_else(
                            || {
                                lines
                                    .last()
                                    .map_or((0, 0), |s| (lines.len() - 1, s.encode_utf16().count()))
                            },
                            |s| (s.paragraph, s.offset_utf16.unwrap_or(0)),
                        );
                        hints.insert((chapter, p, offset, true), *k);
                    }
                    self.sources.extend(hints);
                    break;
                }
            }
        }
        self.inner
            .collect(chapter, body, links, lines, slots, title);
    }

    pub(super) fn resolve(
        self,
        zip: &mut ZipArchive<&mut File>,
        entries: &archive::Entries<'z>,
        chapters: &HashMap<&str, (usize, &[String])>,
    ) -> Result<(Vec<Resolved>, bool)> {
        let (mut rows, complete) = self.inner.resolve(zip, entries, chapters)?;
        let mut counts = HashMap::new();
        rows.retain_mut(|r| {
            // Expanded index entries can share offsets with the original links.
            if r.kind != "index" {
                let source = self
                    .sources
                    .get(&(r.chapter, r.paragraph, r.start, r.point))
                    .copied();
                let target = r
                    .target
                    .and_then(|(c, _, _)| self.targets.get(&c)?.get(&r.fragment))
                    .copied();

                r.kind = resolved_kind(r, source, target);
                if r.kind != "toc"
                    && r.target.is_some_and(|(c, _, _)| {
                        self.self_links
                            .get(&c)
                            .is_some_and(|ids| ids.contains(&r.fragment))
                    })
                {
                    return false;
                }
            }

            let navigation = matches!(r.kind, "toc" | "nav" | "chapter_nav");
            if navigation {
                if r.target.is_none() {
                    return false;
                }
                r.definition = None;
            } else if r.definition.is_none() {
                // Never manufacture a preview from neighbouring spine paragraphs
                // or reparse a whole auxiliary document as a single definition.
                return false;
            }
            let count = counts.entry((r.chapter, navigation)).or_insert(0usize);
            *count += 1;
            *count <= MAX_REFERENCES
        });
        Ok((rows, complete))
    }
}

// Compare non-space characters in document order. Only the stored paragraphs
// define real offsets, including image slots and legacy ruby readings.
fn walk_text(
    body: Node,
    lines: &[String],
    skip_ruby: bool,
    mut visit: impl FnMut(Node, usize, usize, usize, usize),
) -> bool {
    let mut output = lines
        .iter()
        .enumerate()
        .flat_map(|(p, line)| {
            let mut utf16 = 0;
            line.char_indices().filter_map(move |(byte, c)| {
                let offset = utf16;
                utf16 += c.len_utf16();
                (!c.is_whitespace()).then_some((p, byte, offset, c))
            })
        })
        .peekable();
    let mut last = None;
    for node in archive::text_nodes(body) {
        if skip_ruby
            && node
                .ancestors()
                .any(|n| matches!(n.tag_name().name(), "rt" | "rp" | "rtc" | "template"))
        {
            continue;
        }
        for c in node
            .text()
            .unwrap_or_default()
            .chars()
            .filter(|c| !c.is_whitespace())
        {
            // An older book stored the icon as an image or dropped it entirely.
            // Render its button outside the text rather than consuming a glyph.
            if c == '※'
                && node
                    .parent_element()
                    .is_some_and(|n| n.has_attribute("data-ps-note-icon"))
                && output.peek().is_none_or(|v| v.3 != c)
            {
                if let Some(p) = last.or_else(|| output.peek().map(|v| v.0)) {
                    visit(node, p, 0, 0, 0);
                }
                continue;
            }
            let Some((p, byte, offset, actual)) = output.next() else {
                return false;
            };
            if c != actual {
                return false;
            }
            visit(node, p, byte, offset, c.len_utf8());
            last = Some(p);
        }
    }
    output.next().is_none()
}

const HEIMU: &str = "[黑幕]";

// Match across inline elements, including beyond the stored excerpt, without
// copying a second, potentially very long, note or caption.
fn scan_heimu(matched: &mut usize, text: &str) -> bool {
    let marker = HEIMU.as_bytes();
    for byte in text.bytes() {
        if byte == marker[*matched] {
            *matched += 1;
            if *matched == marker.len() {
                return true;
            }
        } else {
            *matched = usize::from(byte == marker[0]);
        }
    }
    false
}

fn marked(node: Node) -> bool {
    let mut matched = 0;
    node.descendants()
        .filter(|n| n.is_text() && !n.ancestors().any(excluded))
        .filter_map(|n| n.text())
        .any(|s| scan_heimu(&mut matched, s))
}

fn note_id(node: Node) -> bool {
    matches!(
        identifier(node).and_then(conventional),
        Some("footnote" | "endnote")
    )
}

fn note_role(node: Node) -> bool {
    matches!(
        semantic(node),
        Some(Semantic::Definition("footnote" | "endnote" | "annotation"))
    )
}

// A numbered paragraph can start a new note even if the publisher omitted
// its id. Treat this as a boundary only, never as evidence for a new link.
static NOTE_NUMBER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"^(?:\[[0-9０-９]{1,6}\]|【[0-9０-９]{1,6}】|［[0-9０-９]{1,6}］|[①-⑳])")
        .expect("valid note number")
});

fn return_link(
    node: Node,
    path: &str,
    entries: &archive::Entries,
    origins: &HashSet<(&str, String)>,
) -> bool {
    if !node.has_tag_name("a") {
        return false;
    }
    if kind(node) == Some("backlink") {
        return true;
    }
    let dest = node
        .attribute("href")
        .and_then(|h| destination(path, h, entries));
    if dest
        .as_ref()
        .is_some_and(|d| origins.contains(d) || reference_id(&d.1))
    {
        return true;
    }
    let label: String = node
        .descendants()
        .filter(|n| n.is_text())
        .filter_map(|n| n.text())
        .flat_map(str::chars)
        .skip_while(|c| c.is_whitespace())
        .take(32)
        .collect();
    // Some books omit the source id but put the note id on the linked number.
    let label = label.trim_end();
    backlink(label) || dest.is_some() && note_id(node) && lexicon::is_pure_note_marker(label)
}

fn paragraph_block(n: Node) -> bool {
    matches!(n.tag_name().name(), "p" | "div" | "blockquote")
}

fn single_item(n: Node) -> bool {
    matches!(n.tag_name().name(), "aside" | "li" | "dd")
}

fn note_collection(n: Node) -> bool {
    tokens(n).any(|s| {
        matches!(
            unprefixed(&s.to_ascii_lowercase()),
            "footnotes" | "endnotes" | "rearnotes" | "notes"
        )
    })
}

fn continuation(block: Node) -> bool {
    if !paragraph_block(block)
        || identifier(block).is_some()
        || note_role(block)
        || heading_level(block).is_some()
    {
        return false;
    }
    let start = short_text(block);
    if start.is_empty() || lexicon::is_note_start_line(&start) || lexicon::is_notes_heading(&start)
    {
        return false;
    }
    let Some(parent) = block.parent_element() else {
        return false;
    };
    if single_item(parent) && !note_collection(parent) {
        return true;
    }
    let Some(previous) = block
        .prev_siblings()
        .skip(1)
        .find(|n| n.is_element() || n.is_text() && n.text().is_some_and(|s| !s.trim().is_empty()))
    else {
        return false;
    };
    // An empty target immediately before its explanation owns just that block.
    if matches!(previous.tag_name().name(), "a" | "span" | "sup")
        && note_id(previous)
        && !previous.has_attribute("href")
        && short_text(previous).is_empty()
    {
        return true;
    }
    if previous.tag_name().name() != block.tag_name().name()
        || previous.attribute("class") != block.attribute("class")
        || previous.attribute("style") != block.attribute("style")
    {
        return false;
    }
    // Matching bare paragraphs are meaningful only inside a declared collection.
    // A heading alone requires positive formatting evidence as well.
    if note_collection(parent) {
        return true;
    }
    (block.has_attribute("class") || block.has_attribute("style"))
        && parent.first_element_child().is_some_and(|h| {
            heading_level(h).is_some() && lexicon::is_notes_heading(&short_text(h))
        })
}

fn next_note_offset(text: &str, marker: lexicon::ParsedMarker<'_>) -> Option<usize> {
    lexicon::scan_markers(text)
        .find(|m| {
            m.family == marker.family
                && m.namespace == marker.namespace
                && m.number.is_some()
                && m.number != marker.number
        })
        .map(|m| m.start_byte)
}

fn note_text(
    node: Node,
    path: &str,
    entries: &archive::Entries,
    origins: &HashSet<(&str, String)>,
) -> Option<String> {
    if matches!(
        node.tag_name().name(),
        "html" | "body" | "ol" | "ul" | "dl" | "nav"
    ) || note_collection(node)
    {
        return None;
    }
    // A fragment may point directly to the linked number. Keep its suffix,
    // stopping at the next numbered item even inside the same text node.
    let on_return = return_link(node, path, entries, origins);
    let label = short_text(node);
    let marker = lexicon::leading_marker(&label);
    let first = if on_return {
        node.ancestors()
            .skip(1)
            .find(|n| {
                paragraph_block(*n)
                    || matches!(
                        n.tag_name().name(),
                        "li" | "aside" | "dd" | "section" | "body"
                    )
            })
            .unwrap_or(node)
    } else {
        node
    };
    let follow = paragraph_block(first)
        && (on_return || note_id(first) || note_role(first) || marker.is_some());
    let suffix = node
        .ancestors()
        .take_while(|&n| n != first)
        .flat_map(|n| n.next_siblings().skip(1));
    let siblings = first
        .next_siblings()
        .skip(1)
        .take_while(|_| follow)
        .filter(|n| {
            !(n.is_comment() || n.is_text() && n.text().is_none_or(|s| s.trim().is_empty()))
        })
        .take_while(|n| continuation(*n));
    let blocks = (!on_return)
        .then_some(first)
        .into_iter()
        .chain(suffix)
        .chain(siblings);
    let mut body = String::new();
    let mut space = false;
    let mut paragraph = false;
    let mut skip_until = 0;
    let mut remaining = MAX_BODY + 1;
    let mut matched = 0;
    let mut ended = false;
    for n in blocks.flat_map(|b| b.descendants()) {
        if ended {
            break;
        }
        if n.range().start < skip_until {
            continue;
        }
        if excluded(n) {
            skip_until = n.range().end;
            continue;
        }
        if n != first && n.is_element() {
            let next = on_return || n.range().start >= first.range().end || !body.is_empty();
            if heading_level(n).is_some()
                || matches!(n.tag_name().name(), "hr" | "section" | "article" | "nav")
                || single_item(n)
                || next && (note_role(n) || identifier(n).is_some())
                || !body.is_empty() && paragraph_block(n) && !continuation(n)
            {
                break;
            }
        }
        if return_link(n, path, entries, origins) {
            if !body.is_empty() || !lexicon::is_pure_note_marker(&short_text(n)) {
                break;
            }
            skip_until = n.range().end;
            continue;
        }
        if paragraph_block(n) || matches!(n.tag_name().name(), "li" | "br" | "dd") {
            paragraph = true;
        }
        if !n.is_text() {
            continue;
        }
        let mut text = n.text().unwrap_or_default();
        if let Some(end) = marker.and_then(|m| next_note_offset(text, m)) {
            text = &text[..end];
            ended = true;
        }
        if scan_heimu(&mut matched, text) {
            return Some(HEIMU.into());
        }
        if remaining == 0 {
            continue;
        }
        for c in text.chars() {
            if c.is_whitespace() {
                space = true;
                continue;
            }
            if (space || paragraph) && !body.is_empty() {
                let sep = if paragraph { "\n\n" } else { " " };
                let take = remaining.min(sep.len());
                body.push_str(&sep[..take]);
                remaining -= take;
                if remaining == 0 {
                    break;
                }
            }
            paragraph = false;
            space = false;
            body.push(c);
            remaining -= 1;
            if remaining == 0 {
                break;
            }
        }
    }
    (!body.is_empty()).then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Mode, Partition, import};
    use std::{
        io::Write,
        path::{Path, PathBuf},
    };
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn fixture(root: &Path, body: &str, notes: &str) -> Result<PathBuf> {
        fixture_spine(root, body, notes, false)
    }
    fn fixture_spine(root: &Path, body: &str, notes: &str, linear: bool) -> Result<PathBuf> {
        fixture_with_slot(root, body, notes, linear, &[])
    }

    fn fixture_with_slot(
        root: &Path,
        body: &str,
        notes: &str,
        linear: bool,
        slot: &[u8],
    ) -> Result<PathBuf> {
        let path = root.join("notes.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        let page = format!(r#"<html xmlns:epub="{OPS}"><body>{body}</body></html>"#);
        for (name, text) in [
            (
                "META-INF/container.xml",
                r#"<container><rootfile full-path="book.opf"/></container>"#,
            ),
            (
                "book.opf",
                r#"<package><manifest>
                <item id="text" href="text/page.xhtml" media-type="application/xhtml+xml"/>
                <item id="end" href="end%20notes.xhtml" media-type="application/xhtml+xml"/>
                <item id="slot" href="slot.png" media-type="image/png"/>
                </manifest><spine><itemref idref="text"/></spine></package>"#,
            ),
            ("text/page.xhtml", page.as_str()),
            ("end notes.xhtml", notes),
            ("slot.png", ""),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            if name == "slot.png" {
                zip.write_all(slot)?;
            } else if linear && name == "book.opf" {
                zip.write_all(
                    text.replace("</spine>", r#"<itemref idref="end"/></spine>"#)
                        .as_bytes(),
                )?;
            } else {
                zip.write_all(text.as_bytes())?;
            }
        }
        zip.finish()?;
        Ok(path)
    }

    #[test]
    fn navigation_sources_remain_distinct_from_indexes_and_untyped_links() -> Result<()> {
        let doc = roxmltree::Document::parse(
            r##"<body xmlns:epub="http://www.idpf.org/2007/ops">
            <nav epub:type="toc"><a href="#ch">Contents</a></nav>
            <nav epub:type="landmarks"><a href="#ch">Start</a></nav>
            <a class="chapter-ref" href="#ch">Chapter</a>
            <nav role="doc-index"><a href="#ch">Index</a></nav>
            <nav epub:type="page-list" role="navigation"><a href="#ch">Page</a></nav>
            <a href="#ch">See also</a>
        </body>"##,
        )?;
        let actual: Vec<_> = doc
            .descendants()
            .filter(|n| n.has_tag_name("a"))
            .map(|a| link_kind(a, None))
            .collect();
        assert_eq!(
            actual,
            [
                Some("toc"),
                Some("nav"),
                Some("chapter_nav"),
                Some(INDEX_REFERENCE),
                Some(PAGE_REFERENCE),
                None
            ]
        );
        for token in [
            "index",
            "indexref",
            "index-reference",
            "doc-index",
            "page-list",
            "pageref",
            "pagebreak",
            "page-reference",
        ] {
            let xml = format!("<nav role='{token}'/>");
            let xml = roxmltree::Document::parse(&xml)?;
            let n = xml.root_element();
            assert_eq!(navigation(n), None);
            assert_eq!(
                kind(n),
                Some(if token.contains("index") {
                    INDEX_REFERENCE
                } else {
                    PAGE_REFERENCE
                })
            );
        }
        Ok(())
    }

    #[test]
    fn definition_markup_does_not_turn_nested_images_or_links_into_note_triggers() -> Result<()> {
        let doc = roxmltree::Document::parse(
            r##"<body>
            <div class="footnotes"><span class="duokan-footnote-content"><a href="#other"><img/></a></span></div>
            <span class="zhushi-content"><img/></span>
            <a class="footnote-backref" href="#fnref1"><img/></a>
            <sup class="footnote-ref"><a href="#other"><img/></a></sup>
            <a href="#ftn2"><img/></a><img role="doc-noteref"/>
            <span id="ednref_3"><img/></span>
        </body>"##,
        )?;
        let triggers: Vec<_> = doc
            .descendants()
            .filter(|n| n.has_tag_name("img"))
            .map(|n| n.ancestors().any(noteref))
            .collect();
        assert_eq!(triggers, [false, false, false, true, true, true, true]);
        assert_eq!(
            doc.descendants()
                .find(|n| identifier(*n) == Some("ednref_3"))
                .and_then(kind),
            Some("endnote")
        );
        Ok(())
    }

    #[test]
    fn glossary_citation_and_backlink_types_are_independent_of_note_icons() -> Result<()> {
        for (token, expected) in [
            ("glossref", "glossary"),
            ("doc-glossary", "glossary"),
            ("doc-biblioref", "citation"),
            ("citation", "citation"),
            ("doc-backlink", "backlink"),
            ("cross-reference", CROSS_REFERENCE),
        ] {
            let xml = format!("<a role='{token}' href='#target'/>");
            let doc = roxmltree::Document::parse(&xml)?;
            let a = doc.root_element();
            assert_eq!(link_kind(a, None), Some(expected));
            assert!(!noteref(a));
            assert_eq!(navigation(a), None);
        }
        Ok(())
    }

    #[test]
    fn index_prose_and_embedded_contents_do_not_change_chapter_role() -> Result<()> {
        let doc = roxmltree::Document::parse(
            r##"<body><h1>Chapter one</h1>
            <nav role="doc-toc"><h2>Contents</h2><a href="#start">Start</a></nav>
            <p>See the index for details.<a role="doc-noteref" href="#fn1">1</a></p>
            <aside id="fn1">Explanation</aside><span id="p2" role="doc-pagebreak"/>
            <a role="doc-pageref" href="#p2">2</a></body>"##,
        )?;
        let body = doc.root_element();
        assert_eq!(document_kind(body, "An index of ideas", false), None);
        assert_eq!(document_kind(body, "Contents", true), None);
        assert!(!is_index_document_heading("See the index"));
        assert!(is_index_document_heading("  INDEX  "));
        assert!(is_index_document_heading("人名索引"));
        assert_eq!(
            body.descendants()
                .filter(|n| is_printed_pagebreak(*n))
                .count(),
            1
        );
        Ok(())
    }

    #[test]
    fn inferred_contents_outrank_target_names_and_roles() {
        let row = Resolved {
            chapter: 0,
            paragraph: 1,
            start: 0,
            label: "第一章".into(),
            image: None,
            point: false,
            kind: "toc",
            doc: "chapter.xhtml".into(),
            fragment: "fn1".into(),
            target: Some((1, 3, 0)),
            definition: None,
        };
        for target in [None, Some("footnote"), Some("chapter_nav")] {
            assert_eq!(resolved_kind(&row, None, target), "toc");
        }
    }

    #[test]
    fn contents_allow_labels_and_misclassified_links_but_stay_local_in_prose() -> Result<()> {
        let doc = roxmltree::Document::parse(
            r##"<body><h1>Table of <em>Contents</em></h1><p>封面</p><p>版权页</p>
            <p>正文</p><p>——</p><p>第一卷　初遇</p>
            <p><a role="doc-noteref" href="book.xhtml#fn1">第一章</a></p>
            <ul><li><a href="book.xhtml#two">第二章</a></li></ul></body>"##,
        )?;
        let body = doc.root_element();
        let kind = document_kind(body, "", false);
        assert_eq!(kind, Some("toc"));
        assert!(
            body.descendants()
                .filter(|n| n.has_tag_name("a"))
                .all(|a| link_kind(a, kind) == Some("toc"))
        );

        let doc = roxmltree::Document::parse(
            r##"<body><nav><h2>目次</h2><a role="doc-noteref" href="#fn1">章节</a></nav>
            <p>正文<a role="doc-noteref" href="#fn2">①</a>。</p>
            <p id="fn2">① 解释</p></body>"##,
        )?;
        let body = doc.root_element();
        assert_eq!(document_kind(body, "目录", true), None);
        let kinds: Vec<_> = body
            .descendants()
            .filter(|n| n.has_tag_name("a"))
            .map(|a| link_kind(a, None))
            .collect();
        assert_eq!(kinds, [Some("toc"), Some("footnote")]);
        Ok(())
    }

    #[test]
    fn contents_can_navigate_to_an_image_only_cover() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(16, 16, image::Rgba([1, 2, 3, 255]))
            .write_to(&mut png, image::ImageFormat::Png)?;
        let path = fixture_with_slot(
            dir.path(),
            r#"<h1>目录</h1><p>正文</p>
            <p><a epub:type="noteref" href="../end%20notes.xhtml">封面</a></p>"#,
            r#"<body><img src="slot.png" alt="封面"/></body>"#,
            true,
            png.get_ref(),
        )?;
        import(&mut p, &path, Mode::Link)?;
        assert!(p.db.query_row(
            "SELECT count(*)=1 FROM epub_links WHERE label='封面' AND channel='navigation'
             AND kind='toc' AND target_chapter=1 AND definition_id IS NULL",
            [],
            |r| r.get::<_, bool>(0),
        )?);
        Ok(())
    }

    #[test]
    fn mixed_navigation_and_previews_keep_their_channels_even_for_shared_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = fixture(
            dir.path(),
            r##"<h1>Chapter one</h1>
            <nav epub:type="toc"><h2>Contents</h2><a href="#start">Start</a></nav>
            <p>𠮷<a class="indexref" href="#start">Index</a>
            <a href="#start">Other</a><a href="#print">Page</a>
            <a epub:type="noteref" href="#fn1">Note</a><a epub:type="noteref" href="#end">End</a></p>
            <h2 id="start">The chapter</h2><p><span id="print" role="doc-pagebreak"/>Text</p>
            <aside id="fn1">Explanation</aside><aside id="end" role="doc-endnote">Later</aside>"##,
            "<body/>",
        )?;
        import(&mut p, &path, Mode::Link)?;
        let mut stmt = p.db.prepare(
            "SELECT label,channel,l.kind,d.body_text FROM epub_links l
            LEFT JOIN epub_definitions d USING(book_id,generation,definition_id) ORDER BY ordinal",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows.len(), 6);
        for (row, (label, channel, k, body)) in rows.iter().zip([
            ("Start", "navigation", "toc", None),
            ("Index", "annotation", "index", Some("The chapter")),
            ("Other", "navigation", "chapter_nav", None),
            ("Page", "annotation", PAGE_REFERENCE, Some("Text")),
            ("Note", "annotation", "footnote", Some("Explanation")),
            ("End", "annotation", "endnote", Some("Later")),
        ]) {
            assert_eq!(
                (
                    row.0.as_str(),
                    row.1.as_str(),
                    row.2.as_str(),
                    row.3.as_deref()
                ),
                (label, channel, k, body)
            );
        }
        Ok(())
    }

    #[test]
    fn only_toc_links_override_numeric_note_ids() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        for title in ["版权页", "目錄", "Contents"] {
            let body = format!(
                r#"<h1>{title}</h1><p><a href="../end%20notes.xhtml#fn1">1</a><a href="../end%20notes.xhtml#fn1">标题</a></p>"#
            );
            let path = fixture_spine(
                dir.path(),
                &body,
                r#"<body><aside id="fn1">目标</aside></body>"#,
                true,
            )?;
            let id = import(&mut p, &path, Mode::Link)?;
            let (channel, k) = if title == "版权页" {
                ("annotation", "footnote")
            } else {
                ("navigation", "toc")
            };
            assert!(p.db.query_row(
                "SELECT count(*)=2 AND min(channel=? AND kind=?)=1 FROM epub_links WHERE book_id=?",
                params![channel, k, id],
                |r| r.get::<_, bool>(0)
            )?);
        }
        Ok(())
    }
    #[test]
    fn marker_families_and_negative_evidence() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let mut labels: Vec<String> = [
            "[5]",
            "⁴",
            "(2)",
            "（3）",
            "【1】",
            "〔1〕",
            "［1］",
            "{1}",
            "「1」",
            "〈1〉",
            "注1",
            "译注1",
            "编注1",
            "校注1",
            "原注1",
            "作者注1",
            "按1",
            "脚注1",
            "尾注1",
            "*",
            "**",
            "***",
            "†",
            "‡",
            "§",
            "¶",
            "※",
            "Ⅲ",
            "ᵃ",
            "<sup>iv</sup>",
            "<sup>b</sup>",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        labels.extend(
            "⁰¹²³⁵⁶⁷⁸⁹"
                .chars()
                .chain('①'..='⑳')
                .chain('㉑'..='㉟')
                .chain('㊱'..='㊿')
                .chain('❶'..='❿')
                .chain('⑴'..='⒇')
                .map(|c| c.to_string()),
        );
        let mut body = format!("<p>𠮷[5]⁴、{}</p>", labels[2..].join("、"));
        body.push_str("<p>x² 10³ m² x<sup>2</sup> 2026年1月2日 [2025] 1.项目</p><pre>甲[5]</pre><p><code>代码①</code></p><ol><li>普通项①</li></ol><h2>注释</h2>");
        for (i, label) in labels.iter().enumerate() {
            let def = label
                .replace("译注", "譯註")
                .replace("编注", "編註")
                .replace("脚注", "腳註");
            body.push_str(&format!("<p>{def} 正文{i}</p>"));
        }
        let file = fixture(dir.path(), &body, "<body/>")?;
        import(&mut p, &file, Mode::Link)?;
        let rows=p.db.prepare("SELECT label,body_text,start_utf16 FROM epub_links JOIN epub_definitions USING(book_id,generation,definition_id) ORDER BY ordinal")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,usize>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (i, label) in labels.iter().enumerate() {
            let plain = label.replace("<sup>", "").replace("</sup>", "");
            assert_eq!(
                rows.get(i).map(|r| (&r.0, &r.1)),
                Some((&plain, &format!("正文{i}"))),
                "marker {label}"
            );
        }
        assert_eq!(rows.len(), labels.len());
        assert_eq!((rows[0].2, rows[1].2), (2, 5));
        Ok(())
    }
    #[test]
    fn endnotes_scope_and_whole_document_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture_spine(
            dir.path(),
            r#"<h1>第一章</h1><p>正文[1]和①以及译注1</p><p><a href="../end%20notes.xhtml">注释页</a></p>"#,
            "<body><h1>尾注</h1><h2>第一章</h2><p>[1] 甲</p><p>① 乙</p><p>譯註1 丙</p><h2>第二章</h2><p>[1] 丁</p></body>",
            true,
        )?;
        import(&mut p, &file, Mode::Link)?;
        assert!(p.db.query_row("SELECT count(*)=3 AND count(DISTINCT series_key)=3 AND min(target_chapter)=1 AND max(target_chapter)=1 AND max(body_text='丁')=0 FROM epub_definitions WHERE kind='endnote'",[],|r|r.get::<_,bool>(0))?);
        assert!(p.db.query_row("SELECT count(*)=1 FROM epub_links WHERE channel='navigation' AND kind='chapter_nav' AND target_chapter=1 AND target_paragraph IS NULL",[],|r|r.get::<_,bool>(0))?);
        let file = fixture(
            dir.path(),
            r#"<p>书<a epub:type="noteref" href="../end%20notes.xhtml">①</a></p>"#,
            "<body><aside>独立注释</aside></body>",
        )?;
        import(&mut p, &file, Mode::Link)?;
        assert!(p.db.query_row("SELECT count(*)=1 FROM epub_definitions WHERE fragment IS NULL AND target_chapter IS NULL AND body_text='独立注释'",[],|r|r.get::<_,bool>(0))?);
        Ok(())
    }

    #[test]
    fn illustrated_repeated_labels_use_final_utf16_offsets_and_distinct_documents() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<p>序</p><img src="../slot.png"/><p>𠮷1 &amp; <a epub:type="noteref" href="#fn1"><sup>1</sup></a>、<a role="doc-noteref" href="../end%20notes.xhtml#fn1">②</a>再<a href="#fn1">1</a>[黑幕]</p>
            <aside id="fn1"><p>同<em>页</em></p><a href="#back">返</a><script>bad()</script><p>注</p></aside>"##,
            r#"<body><li id="fn1" role="doc-endnote">跨文件</li></body>"#,
        )?;
        let book = import(&mut p, &file, Mode::Link)?;
        let json: String = p.db.query_row(
            "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items WHERE book_id=?",
            [&book],
            |r| r.get(0),
        )?;
        let lines: Vec<String> = serde_json::from_str(&json)?;
        assert_eq!(&lines[..3], ["序", "", "𠮷1 & 1、②再1[黑幕]"]);
        let mut st = p.db.prepare(
            "SELECT paragraph_index,label,body_text,start_utf16,end_utf16 FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
             WHERE book_id=? ORDER BY ordinal",
        )?;
        let rows = st
            .query_map([&book], |r| {
                Ok((
                    r.get::<_, usize>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, usize>(3)?,
                    r.get::<_, usize>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            [
                (2, "1".into(), "同页\n\n注".into(), 6, 7),
                (2, "②".into(), "跨文件".into(), 8, 9),
                (2, "1".into(), "同页\n\n注".into(), 10, 11),
            ]
        );
        Ok(())
    }

    #[test]
    fn note_offsets_follow_stored_paragraphs_on_repair_and_reflow_on_upgrade() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<p>甲<sup><a href="../end%20notes.xhtml#n"> 𠮷 </a></sup>乙</p>"##,
            r#"<body><aside id="n">尾注</aside></body>"#,
        )?;
        let book = import(&mut p, &file, Mode::Link)?;
        let note = |db: &rusqlite::Connection| -> rusqlite::Result<(String, usize, usize, usize)> {
            db.query_row(
                "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)),paragraph_index,start_utf16,end_utf16
                 FROM spine_items JOIN epub_links l ON spine_items.id=l.spine_id JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation AND d.definition_id=l.definition_id
                 WHERE spine_items.book_id=? AND label='𠮷' AND body_text='尾注'",
                [&book],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
        };
        // A link-only repair must not touch an already current chapter.
        p.db.execute_batch(
            "CREATE TEMP TRIGGER keep_chapter BEFORE UPDATE ON spine_items
             BEGIN SELECT RAISE(ABORT,'chapter rewritten'); END;",
        )?;
        let current = (r#"["甲 𠮷 乙"]"#.to_owned(), 0, 2, 4);
        assert_eq!(note(&p.db)?, current);
        assert_eq!(p.db.execute("DELETE FROM epub_links", [])?, 1);
        assert_eq!(import(&mut p, &file, Mode::Link)?, book);
        assert_eq!(note(&p.db)?, current);
        p.db.execute_batch("DROP TRIGGER keep_chapter")?;
        // A notes-only repair uses the existing split layout and UTF-16 offsets.
        assert_eq!(p.db.execute("DELETE FROM epub_links", [])?, 1);
        p.db.execute(
            "UPDATE spine_items SET paragraphs_json=?,paragraphs_blob=NULL,content_version=4 WHERE book_id=?",
            params![serde_json::to_string(&["甲", "𠮷", "乙"])?, book],
        )?;
        let tx = p.db.transaction()?;
        let sink = Sink::new(&tx, &book)?;
        archive::prepare(&mut File::open(&file)?, false, Some(&sink))?.refresh_notes(&sink)?;
        tx.commit()?;
        assert_eq!(note(&p.db)?, (r#"["甲","𠮷","乙"]"#.to_owned(), 1, 0, 2));
        // Reimporting an older content version reflows the source and its anchors together.
        assert_eq!(import(&mut p, &file, Mode::Link)?, book);
        assert_eq!(note(&p.db)?, current);
        p.db.execute("DELETE FROM spine_items WHERE book_id=?", [&book])?;
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)", [], |r| r
                .get::<_, usize>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn rejects_external_traversal_scripts_cycles_and_unverified_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<a href="https://example.invalid/#fn">a</a><a href="//host/#fn">b</a>
            <a href="javascript:bad()#fn">c</a><a href="../../text/page.xhtml#fn">d</a>
            <a href="%2e%2e/text/page.xhtml#fn">e</a><a href="#fnMissing">f</a>
            <sup><a href="#ordinary">g</a></sup><a href="#fnFalse">h</a>
            <a role="doc-noteref" href="#loop">i</a><a id="loop" role="doc-noteref" href="#loop">j</a>
            <a role="doc-noteref" href="#onlyScript">k</a><script id="onlyScript">bad()</script>
            <aside id="fn">hidden</aside><p id="ordinary">chapter</p><p id="fnFalse">text</p>
            <p id="fnSelf">self<a href="#fnSelf">self</a></p>
            <sup><a id="r" href="#ok">yes</a></sup><p id="ok">verified<a href="#r">return</a></p>"##,
            "<body/>",
        )?;
        import(&mut p, &file, Mode::Link)?;
        let labels: String = p.db.query_row(
            "SELECT group_concat(label || body_text) FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id) WHERE l.kind='footnote'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(labels, "yesverified");
        assert!(p.db.query_row("SELECT count(*)=0 FROM epub_links WHERE label IN ('a','b','c','d','e','f','i','j','k','self') OR (channel='navigation' AND label NOT IN ('g','h'))", [], |r| r.get::<_,bool>(0))?);
        Ok(())
    }

    #[test]
    fn semantics_icons_backlinks_and_book_targets() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r##"<p>甲<a class="duokan-footnote" href="#ftn1"><img src="icon.png"/></a><a role="doc-biblioref" href="#bib3">文献3</a><a epub:type="glossref" href="#word">词</a><a epub:type="annoref" href="#entry">批</a><a id="a1" href="#other">另见</a><a href="#n4">⑳</a></p>
        <aside class="duokan-footnote-item" id="ftn1"><p>上</p><p>下</p></aside>
        <li role="doc-biblioentry" id="bib3">见<a href="book">书名</a><a role="doc-backlink" href="#r">回</a></li>
        <dd id="word">释义</dd><p id="entry">批语</p><p id="other">正文<a href="#a1">返回</a></p><p id="n4">注</p>"##,
            "<body/>",
        )?;
        import(&mut p, &file, Mode::Link)?;
        let rows=p.db.prepare("SELECT l.kind,body_text,l.target_paragraph FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id) WHERE l.target_chapter=0 ORDER BY ordinal")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,usize>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        // The resolver filters the return link from the preview list.
        assert_eq!(rows.len(), 6);
        assert_eq!(rows[0], ("footnote".into(), "上\n\n下".into(), 1));
        assert_eq!(rows[1], ("citation".into(), "见书名".into(), 3));
        assert_eq!(rows[2].0, "glossary");
        assert_eq!(rows[3].0, "annotation");
        assert_eq!(rows[4].0, CROSS_REFERENCE);
        assert_eq!(rows[5].0, "footnote");
        assert_eq!(
            p.db.query_row(
                "SELECT kind FROM epub_links WHERE label='另见'",
                [],
                |r| r.get::<_, String>(0)
            )?,
            CROSS_REFERENCE
        );
        Ok(())
    }
    #[test]
    fn resolves_spine_backlinks_and_legacy_icons_without_changing_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture_spine(
            dir.path(),
            r#"<p>甲<a class="duokan-footnote" href="../end%20notes.xhtml#ftn2"><img src="icon.png"/></a>乙<a id="here" href="../end%20notes.xhtml#there">参照</a></p>"#,
            r#"<body><p>序</p><p id="ftn2">注释</p><p id="there">卷二<a href="text/page.xhtml#here">回</a></p></body>"#,
            true,
        )?;
        let book = import(&mut p, &file, Mode::Link)?;
        p.db.execute(
            "UPDATE spine_items SET paragraphs_json=? WHERE book_id=? AND ordinal=0",
            params![r#"["甲乙参照"]"#, book],
        )?;
        import(&mut p, &file, Mode::Link)?;
        let count:usize=p.db.query_row("SELECT count(*) FROM epub_links WHERE channel='annotation' AND target_chapter=1 AND ((source_kind='point' AND target_paragraph=1) OR (kind='cross_reference' AND target_paragraph=2 AND start_utf16=2))",[],|r|r.get(0))?;
        assert_eq!(count, 2);
        Ok(())
    }
    #[test]
    fn backlink_targets_keep_their_own_text_and_continuation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let long = "𠮷a".repeat(12000);
        let file = fixture(
            dir.path(),
            r#"<p>文<a id="r1" epub:type="noteref" href="../end%20notes.xhtml#fn1">[1]</a>
            <a id="r2" epub:type="noteref" href="../end%20notes.xhtml#fn2">[2]</a></p>"#,
            &format!(
                r#"<body><section role="doc-endnotes">
                <p>前文<a id="fn1" href="text/page.xhtml#r1"><sup>[1]</sup></a>首段{long}</p>
                <p>续<em>段</em><a href="text/page.xhtml#r1">返回</a></p>
                <p><a id="fn2" role="doc-backlink" href="text/page.xhtml#r2">[2]</a>第二条</p>
                <h2>下一章</h2><p>正文</p></section></body>"#
            ),
        )?;
        import(&mut p, &file, Mode::Link)?;
        let rows =
            p.db.prepare("SELECT body_text,truncated FROM epub_definitions ORDER BY fragment")?
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            [
                (format!("首段{long}\n\n续段"), false),
                ("第二条".into(), false)
            ]
        );
        Ok(())
    }

    #[test]
    fn duplicate_targets_stay_separate_and_missing_ids_do_not_borrow_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r#"<p><a epub:type="noteref" href="../end%20notes.xhtml#fn1">[1]</a>
            <a epub:type="noteref" href="../end%20notes.xhtml#fn2">[2]</a></p>"#,
            r#"<body><section class="endnotes"><p id="fn1">甲</p><p>续</p>
            <p id="fn1">乙</p><p role="doc-endnote">无编号</p></section></body>"#,
        )?;
        import(&mut p, &file, Mode::Link)?;
        let (text, candidates): (String, String) = p.db.query_row(
            "SELECT body_text,candidates_json FROM epub_definitions WHERE fragment='fn1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(text, "甲\n\n续");
        let candidates: serde_json::Value = serde_json::from_str(&candidates)?;
        assert_eq!(candidates[0]["excerpt"], text);
        assert_eq!(candidates[1]["excerpt"], "乙");
        assert!(p.db.query_row(
            "SELECT count(*)=0 FROM epub_definitions WHERE fragment='fn2' AND body_text<>''",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }

    #[test]
    fn inline_backlinks_stop_at_the_next_note_even_without_a_block_id() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let file = fixture(
            dir.path(),
            r#"<p><a id="r1" epub:type="noteref" href="../end%20notes.xhtml#fn1">[1]</a>
            <a id="r2" epub:type="noteref" href="../end%20notes.xhtml#fn2">[2]</a>
            <a href="../end%20notes.xhtml#prose">参见</a></p>"#,
            r#"<body><p><sup><a id="fn1" href="text/page.xhtml#r1">[1]</a></sup>甲
            <script>无关</script><a id="fn2" href="text/page.xhtml#r2">[2]</a>乙</p>
            <p>续</p><p><span>[3]</span> 没有锚点</p>
            <p id="prose">正文</p><p>下一段</p></body>"#,
        )?;
        import(&mut p, &file, Mode::Link)?;
        let rows =
            p.db.prepare("SELECT body_text FROM epub_definitions ORDER BY fragment")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows, ["甲", "乙", "正文"]);
        Ok(())
    }

    #[test]
    fn unstructured_notes_stop_at_prose_and_at_the_next_inline_number() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = fixture(
            dir.path(),
            r#"<p>文<a epub:type="noteref" href="../end%20notes.xhtml#fn1">①</a>
            <a epub:type="noteref" href="../end%20notes.xhtml#fn3">③</a>
            <a epub:type="noteref" href="../end%20notes.xhtml#fn6">⑥</a></p>"#,
            r#"<body><p id="fn1">① 第一条</p><p>普通正文一</p><p>普通正文二</p>
            <p id="fn3"><b>③</b>第三条④第四条⑤第五条[黑幕]</p>
            <aside id="fn6"><p>第六条</p><p>续<em>段</em><a role="doc-backlink"
            href="text/page.xhtml">返回正文</a>不属于注文</p><p>正文</p></aside></body>"#,
        )?;
        import(&mut p, &path, Mode::Link)?;
        let rows =
            p.db.prepare("SELECT body_text FROM epub_definitions ORDER BY fragment")?
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows, ["第一条", "第三条", "第六条\n\n续段"]);
        Ok(())
    }

    #[test]
    fn only_matching_blocks_continue_in_named_note_sections() -> Result<()> {
        for title in ["注文", "註文"] {
            let xml = format!(
                r#"<section><h2>{title}</h2><p class="entry" id="fn1">①甲</p>
                <p class="entry">续段</p><p class="entry"><em>②</em>乙</p>
                <p>正文</p><hr/><p class="entry">下一节</p></section>"#
            );
            let doc = roxmltree::Document::parse(&xml)?;
            let blocks: Vec<_> = doc
                .descendants()
                .filter(|n| n.has_tag_name("p"))
                .map(continuation)
                .collect();
            assert_eq!(blocks, [false, true, false, false, false]);
        }
        let doc = roxmltree::Document::parse(
            "<body><p id='fn1'>①甲</p><p>正文</p><div>另一段</div><blockquote>引文</blockquote></body>",
        )?;
        assert!(!doc.descendants().any(continuation));
        Ok(())
    }

    #[test]
    fn plain_spine_anchors_do_not_borrow_following_paragraphs() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = fixture_spine(
            dir.path(),
            r#"<p><a href="../end%20notes.xhtml#spot">继续</a></p>"#,
            r#"<body><h1>章节</h1><p id="spot"></p><p>不应弹出这段正文</p></body>"#,
            true,
        )?;
        import(&mut p, &path, Mode::Link)?;
        assert!(p.db.query_row(
            "SELECT count(*)=1 FROM epub_links WHERE label='继续' AND channel='navigation'
             AND target_chapter=1 AND definition_id IS NULL",
            [],
            |r| r.get::<_, bool>(0),
        )?);
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM epub_definitions", [], |r| r
                .get::<_, usize>(0))?,
            0
        );
        Ok(())
    }

    #[test]
    fn paragraph_cut_sets_truncated_and_late_manual_markers_still_hide_text() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let long = "甲".repeat(MAX_BODY);
        let file = fixture(
            dir.path(),
            r#"<p><a href="../end%20notes.xhtml#fn1">[1]</a>
            <a href="../end%20notes.xhtml#fn2">[2]</a></p>"#,
            &format!(
                r#"<body><aside id="fn1"><p>{long}</p><p>尾</p></aside>
                <aside id="fn2"><p>{long}乙</p><p>[黑<em>幕</em>]秘密</p></aside></body>"#
            ),
        )?;
        import(&mut p, &file, Mode::Link)?;
        let rows = p.db.prepare(
            "SELECT length(body_text),truncated,has_heimu FROM epub_definitions ORDER BY fragment",
        )?.query_map([], |r| Ok((r.get::<_, usize>(0)?, r.get::<_, bool>(1)?, r.get::<_, bool>(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(
            rows,
            [
                (MAX_BODY, true, false),
                (HEIMU.chars().count(), false, true)
            ]
        );
        Ok(())
    }

    #[test]
    fn limits_references_and_unicode_body_without_truncating_source() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let body = format!(
            r#"<p>{}</p><aside id="fn">{}</aside>"#,
            r##"<a role="doc-noteref" href="#fn">1</a>"##.repeat(4097),
            "𠮷".repeat(16400)
        );
        let file = fixture(dir.path(), &body, "<body/>")?;
        import(&mut p, &file, Mode::Link)?;
        let counts: (usize, usize, usize) = p.db.query_row(
            "SELECT count(*),min(length(body_text)),json_array_length(coalesce(paragraphs_json,ps_inflate(paragraphs_blob)))
             FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id) JOIN spine_items ON spine_id=spine_items.id",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(counts, (4097, 16400, 2));
        assert!(p.db.query_row(
            "SELECT count(*)=1 AND min(truncated)=0 FROM epub_definitions",
            [],
            |r| r.get::<_, bool>(0)
        )?);
        let text: String = p.db.query_row(
            "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&text)?,
            ["1".repeat(4097), "𠮷".repeat(16400)]
        );
        Ok(())
    }
}
