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
const MAX_REFERENCES: usize = 1024;
const MAX_BODY: usize = 16384;

fn tokens<'a>(node: Node<'a, '_>) -> impl Iterator<Item = &'a str> {
    [
        node.attribute((OPS, "type")),
        node.attribute("role"),
        node.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_ascii_whitespace)
}

fn kind(node: Node) -> Option<&'static str> {
    tokens(node)
        .chain([node.tag_name().name()])
        .find_map(|s| match s.trim_start_matches("doc-") {
            "glossref" | "glossdef" | "glossary" | "dd" => Some("glossary"),
            "blockquote" | "cite" | "figcaption" | "epigraph" | "biblioref" | "biblioentry"
            | "citation" => Some("citation"),
            "annotation" | "annoref" => Some("annotation"),
            "footnote"
            | "noteref"
            | "endnote"
            | "rearnote"
            | "zhushi"
            | "kindle-footnote"
            | "kindle-noteref"
            | "kindle-footnote-ref"
            | "calibre-footnote"
            | "calibre-footnote-ref"
            | "calibre-noteref"
            | "duokan-noteref"
            | "footnote-ref"
            | "duokan-footnote-link"
            | "note-link"
            | "duokan-footnote"
            | "duokan-footnote-item"
            | "duokan-footnote-content" => Some("footnote"),
            _ => None,
        })
}
pub(super) fn noteref(node: Node) -> bool {
    tokens(node).any(|s| {
        matches!(
            s.trim_start_matches("doc-"),
            "noteref" | "glossref" | "biblioref" | "annoref" | "duokan-footnote" | "note-link"
        )
    }) || (node.has_tag_name("a") && kind(node).is_some())
}
fn note_element(node: Node) -> bool {
    node.has_tag_name("aside") || node.has_tag_name("li") || kind(node).is_some()
}
fn fragment_kind(fragment: &str) -> Option<&'static str> {
    let lower = fragment.to_ascii_lowercase();
    let s = lower.trim_start_matches(['_', '-']);
    if s.starts_with("gloss") {
        Some("glossary")
    } else if s.starts_with("cit") || s.starts_with("bib") {
        Some("citation")
    } else if s.starts_with("ref") {
        Some("reference")
    } else if ["fn", "ftn", "note", "endnote", "en", "zhu"]
        .iter()
        .any(|prefix| s.starts_with(prefix))
        || s.strip_prefix('n')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        Some("footnote")
    } else {
        None
    }
}
fn marker(label: &str) -> bool {
    let s = label.trim();
    if matches!(s, "*" | "†" | "‡")
        || (s.chars().count() == 1 && matches!(s.chars().next(), Some('①'..='⑳')))
    {
        return true;
    }
    if NUMBER.find(s).is_some_and(|m| m.as_str() == s) {
        return true;
    }
    let digits = s.strip_prefix('注').unwrap_or(s);
    !digits.is_empty() && digits.len() <= 6 && digits.bytes().all(|c| c.is_ascii_digit())
}

fn excluded(n: Node) -> bool {
    matches!(
        n.tag_name().name(),
        "head" | "script" | "style" | "iframe" | "object" | "template" | "svg" | "form"
    )
}

fn destination<'z>(
    doc: &'z str,
    href: &str,
    entries: &archive::Entries<'z>,
) -> Option<(&'z str, String)> {
    let (path, fragment) = href.trim().split_once('#')?;
    let fragment = percent_decode_str(fragment).decode_utf8().ok()?;
    if fragment.is_empty() || fragment.contains('#') || fragment.chars().any(char::is_control) {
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

pub(super) struct Reference<'z> {
    anchor: Range<usize>,
    doc: &'z str,
    fragment: String,
    explicit: bool,
    kind: Option<&'static str>,
    candidate: bool,
    source: &'z str,
    source_id: Option<String>,
    span: Option<Span>,
}

struct Span {
    paragraph: usize,
    bytes: Range<usize>,
    start_utf16: usize,
}

pub(super) fn references<'z>(
    body: Node,
    source: &'z str,
    entries: &archive::Entries<'z>,
    documents: &HashSet<&str>,
) -> Vec<Reference<'z>> {
    body.descendants()
        .filter(|n| n.has_tag_name("a"))
        .filter_map(|a| {
            if a.ancestors()
                .any(|n| excluded(n) || n.has_tag_name("aside"))
                || tokens(a).any(|s| matches!(s, "backlink" | "doc-backlink"))
            {
                return None;
            }
            let (doc, fragment) = destination(source, a.attribute("href")?, entries)?;
            let explicit =
                noteref(a) || a.parent_element().is_some_and(noteref) || a.children().any(noteref);
            let source_id = a
                .ancestors()
                .find_map(|n| n.attribute("id").or_else(|| n.attribute("name")))
                .map(str::to_owned);
            let label: String = a
                .descendants()
                .filter(|n| n.is_text())
                .filter_map(|n| n.text())
                .collect();
            let prefix = fragment_kind(&fragment);
            let candidate = explicit
                || prefix.is_some()
                || marker(&label)
                || a.ancestors()
                    .chain(a.children())
                    .any(|n| n.has_tag_name("sup"));
            if (doc != source && !documents.contains(doc))
                || (doc == source
                    && a.ancestors().any(|n| {
                        n.attribute("id").or_else(|| n.attribute("name")) == Some(fragment.as_str())
                    }))
                || (!candidate && source_id.is_none())
                || matches!(label.trim(), "↑" | "↩" | "返回" | "返" | "return")
            {
                return None;
            }
            let kind = kind(a)
                .or_else(|| a.parent_element().filter(|n| noteref(*n)).and_then(kind))
                .or(prefix);
            Some(Reference {
                anchor: a.range(),
                doc,
                fragment,
                explicit,
                kind,
                candidate,
                source,
                source_id,
                span: None,
            })
        })
        .take(MAX_REFERENCES)
        .collect()
}

struct Occurrence<'z> {
    source: &'z str,
    source_id: Option<String>,
    explicit: bool,
    kind: Option<&'static str>,
    candidate: bool,
    chapter: usize,
    ordinal: usize,
    paragraph: usize,
    start: usize,
    unanchored: bool,
    label: String,
}

pub(super) struct Resolved {
    pub chapter: usize,
    paragraph: usize,
    ordinal: usize,
    label: String,
    body: String,
    start: usize,
    kind: &'static str,
    target: Option<(usize, usize)>,
    unanchored: bool,
}
impl Resolved {
    pub fn insert(&self, sink: &Sink) -> Result<()> {
        sink.db
            .prepare_cached(
                "INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,
            label,body_text,start_utf16,end_utf16,kind,target_chapter,target_paragraph,unanchored)
            SELECT id,book_id,ordinal,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12 FROM spine_items
            WHERE book_id=?1 AND ordinal=?2",
            )?
            .execute(params![
                sink.id,
                self.chapter,
                self.paragraph,
                self.ordinal,
                self.label,
                self.body,
                self.start,
                self.start + self.label.encode_utf16().count(),
                self.kind,
                self.target.map(|p| p.0),
                self.target.map(|p| p.1),
                self.unanchored
            ])?;
        Ok(())
    }
}

static NUMBER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"[①-⑳]|\(注?[0-9]{1,3}\)|（注?[0-9]{1,3}）|\[注?[0-9]{1,3}\]|〔注?[0-9]{1,3}〕|【注?[0-9]{1,3}】").unwrap()
});
fn number(s: &str) -> Option<usize> {
    let c = s.chars().next()?;
    if ('①'..='⑳').contains(&c) {
        return Some(c as usize - '①' as usize + 1);
    }
    s.trim_matches(|c: char| !c.is_ascii_digit()).parse().ok()
}

// Require a distinct terminal definition or explicit note container.
fn numbered(chapter: usize, body: Node, lines: &[String], mut ordinal: usize) -> Vec<Resolved> {
    if ordinal >= MAX_REFERENCES
        || (!lines.iter().any(|s| NUMBER.is_match(s))
            && !body.descendants().any(|n| n.has_tag_name("sup")))
    {
        return vec![];
    }
    let mut semantic = HashSet::new();
    let mut ordered = HashMap::new();
    let mut references = Vec::new();
    let mut linked = HashSet::new();
    let mut list_indices = HashMap::new();
    let mut seen = None;
    let mut visit = |n: Node, p: usize, byte: usize, offset: usize, _: usize| {
        if seen == Some(n.id()) {
            return;
        }
        seen = Some(n.id());
        if n.ancestors()
            .any(|a| a.has_tag_name("a") && a.has_attribute("href"))
        {
            linked.insert((p, byte));
        }
        if n.ancestors().any(|a| {
            a.has_tag_name("aside")
                || tokens(a).any(|s| {
                    matches!(
                        s,
                        "notes"
                            | "footnote"
                            | "footnotes"
                            | "endnotes"
                            | "endnote"
                            | "duokan-footnote-content"
                    )
                })
        }) {
            semantic.insert(p);
            if let Some(li) = n.ancestors().find(|a| a.has_tag_name("li"))
                && let Some(ol) = li.parent_element().filter(|a| a.has_tag_name("ol"))
            {
                let start = ol
                    .attribute("start")
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(1usize);
                let next = list_indices.entry(ol.id()).or_insert((None, start));
                if next.0 != Some(li.id()) {
                    next.0 = Some(li.id());
                    let index = li
                        .attribute("value")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(next.1);
                    ordered.insert(p, index);
                    next.1 = index.saturating_add(1);
                }
            }
        } else if n.ancestors().any(|a| a.has_tag_name("sup")) {
            let s = n.text().unwrap_or("").trim();
            if references.len() < MAX_REFERENCES
                && s.len() <= 3
                && !lines[p][..byte].ends_with(['(', '（', '[', '【', '〔'])
                && let Ok(k) = s.parse::<usize>()
            {
                references.push((k, p, byte, offset, s.to_owned()));
            }
        }
    };
    if !walk_text(body, lines, true, &mut visit) {
        return vec![];
    }
    let mut defs = HashMap::new();
    let mut tail = true;
    for (p, line) in lines.iter().enumerate().rev() {
        if line.trim().is_empty() {
            continue;
        }
        let first = NUMBER
            .find(line)
            .filter(|m| line[..m.start()].trim().is_empty());
        let definition = first
            .and_then(|m| Some((number(m.as_str())?, line[m.end()..].trim())))
            .or_else(|| Some((*ordered.get(&p)?, line.trim())));
        if (tail || semantic.contains(&p))
            && let Some((k, text)) = definition
            && !text.is_empty()
            && !linked.contains(&(p, 0))
        {
            defs.entry(k)
                .and_modify(|v| *v = None)
                .or_insert(Some((p, text)));
            continue;
        }
        tail = false;
        if semantic.contains(&p) {
            continue;
        }
        let mut last = 0;
        let mut offset = 0;
        for m in NUMBER.find_iter(line) {
            if references.len() >= MAX_REFERENCES {
                return vec![];
            }
            offset += line[last..m.start()].encode_utf16().count();
            last = m.start();
            if let Some(k) = number(m.as_str()) {
                references.push((k, p, m.start(), offset, m.as_str().to_owned()));
            }
        }
    }
    let mut result = vec![];
    references.sort_by_key(|r| (r.1, r.2));
    for (k, p, byte, start, label) in references {
        if ordinal >= MAX_REFERENCES {
            break;
        }
        if linked.contains(&(p, byte)) {
            continue;
        }
        if let Some(Some((target, text))) = defs.get(&k)
            && p < *target
        {
            result.push(Resolved {
                chapter,
                paragraph: p,
                ordinal,
                label,
                body: text.chars().take(MAX_BODY).collect(),
                start,
                kind: "footnote",
                target: Some((chapter, *target)),
                unanchored: false,
            });
            ordinal += 1;
        }
    }
    result
}

#[derive(Default)]
pub(super) struct Notes<'z> {
    resolved: Vec<Resolved>,
    documents: HashMap<&'z str, HashMap<String, Vec<Occurrence<'z>>>>,
}

impl<'z> Notes<'z> {
    pub(super) fn collect(
        &mut self,
        chapter: usize,
        body: Node,
        mut links: Vec<Reference<'z>>,
        lines: &[String],
    ) -> bool {
        let inferred = numbered(chapter, body, lines, links.len());
        let any = !inferred.is_empty();
        self.resolved.extend(inferred);
        if links.is_empty() {
            return any;
        }
        if !align(body, &mut links, lines, true) {
            // Imported V3 books may have counted ruby readings as selectable
            // text. Rebuild only their note coordinates, keeping existing rows.
            for link in &mut links {
                link.span = None;
            }
            if !align(body, &mut links, lines, false) {
                return false;
            }
        }
        if links.iter().all(|l| l.span.is_none()) {
            return false;
        }
        for (ordinal, link) in links.into_iter().enumerate() {
            let Some(span) = link.span else { continue };
            let unanchored = span.bytes.is_empty();
            let label = if unanchored {
                "※".to_owned()
            } else {
                lines[span.paragraph][span.bytes].to_owned()
            };
            self.documents
                .entry(link.doc)
                .or_default()
                .entry(link.fragment)
                .or_default()
                .push(Occurrence {
                    source: link.source,
                    source_id: link.source_id,
                    explicit: link.explicit,
                    kind: link.kind,
                    candidate: link.candidate,
                    chapter,
                    ordinal,
                    paragraph: span.paragraph,
                    start: span.start_utf16,
                    unanchored,
                    label,
                });
        }
        true
    }

    pub(super) fn resolve(
        self,
        zip: &mut ZipArchive<&mut File>,
        entries: &archive::Entries<'z>,
        chapters: &HashMap<&str, (usize, &[String])>,
    ) -> Vec<Resolved> {
        let mut resolved = self.resolved;
        // Parse each referenced ZIP entry once, even for shared non-spine endnotes.
        // A broken optional target must not prevent reading the source book.
        for (path, mut wanted) in self.documents {
            let Ok(bytes) = archive::read(zip, path) else {
                continue;
            };
            let mut repaired = String::new();
            let Ok(raw) = archive::page_xml(bytes) else {
                continue;
            };
            let Ok(doc) = archive::parse_page(&raw, &mut repaired) else {
                continue;
            };
            let target = target_positions(&doc, chapters.get(path).copied());
            for node in doc.descendants().filter(|n| n.is_element()) {
                let Some(id) = node.attribute("id").or_else(|| node.attribute("name")) else {
                    continue;
                };
                let Some(refs) = wanted.remove(id) else {
                    continue;
                };
                // Some publishers place an empty fragment marker inside the
                // actual aside. A link with its own href is never such a marker.
                let node = if matches!(node.tag_name().name(), "a" | "span")
                    && !node.has_attribute("href")
                    && (!node.has_children() || node.text().is_some_and(marker))
                {
                    node.ancestors()
                        .find(|n| note_element(*n))
                        .or_else(|| node.parent_element().filter(|n| n.has_tag_name("p")))
                        .or_else(|| {
                            node.next_sibling_element().filter(|n| {
                                note_element(*n) || matches!(n.tag_name().name(), "p" | "div")
                            })
                        })
                        .unwrap_or(node)
                } else {
                    node
                };
                if node
                    .ancestors()
                    .any(|n| excluded(n) || noteref(n) || n.has_tag_name("a"))
                {
                    continue;
                }
                let semantic = node.ancestors().any(|n| {
                    note_element(n)
                        || tokens(n).any(|s| matches!(s, "footnotes" | "endnotes" | "doc-endnotes"))
                });
                let backlinks: HashSet<_> = node
                    .descendants()
                    .filter(|n| n.has_tag_name("a"))
                    .filter_map(|n| destination(path, n.attribute("href")?, entries))
                    .collect();
                let origins: HashSet<_> = refs
                    .iter()
                    .filter_map(|r| Some((r.source, r.source_id.clone()?)))
                    .collect();
                let Some(body) = note_text(node, path, entries, &origins) else {
                    continue;
                };
                let position = target.get(&node.range().start);
                for r in refs {
                    let linked = r
                        .source_id
                        .as_ref()
                        .is_some_and(|id| backlinks.contains(&(r.source, id.clone())));
                    let conventional = marker(&r.label)
                        || (r.kind.is_some() && id.chars().any(|c| c.is_ascii_digit()));
                    if !(r.explicit || (r.candidate && semantic) || linked || conventional) {
                        continue;
                    }
                    let semantic_kind = node.ancestors().find_map(kind);
                    let kind = r
                        .kind
                        .filter(|_| r.explicit)
                        .or(semantic_kind)
                        .or(r.kind)
                        .unwrap_or(if linked && !marker(&r.label) {
                            "reference"
                        } else {
                            "footnote"
                        });
                    resolved.push(Resolved {
                        chapter: r.chapter,
                        paragraph: r.paragraph,
                        ordinal: r.ordinal,
                        label: r.label,
                        body: body.clone(),
                        start: r.start,
                        kind,
                        target: position.copied(),
                        unanchored: r.unanchored,
                    });
                }
            }
        }
        resolved
    }
}

// Map element starts to the first actual paragraph in the stored chapter.
fn target_positions(
    doc: &roxmltree::Document,
    chapter: Option<(usize, &[String])>,
) -> HashMap<usize, (usize, usize)> {
    let mut positions = HashMap::new();
    let Some((chapter, lines)) = chapter else {
        return positions;
    };
    let body = doc
        .descendants()
        .find(|n| n.has_tag_name("body"))
        .unwrap_or(doc.root_element());
    // Only keep coordinates for elements that can be addressed by a link.
    for skip_ruby in [true, false] {
        let mut seen = None;
        if walk_text(body, lines, skip_ruby, |node, p, _, _, _| {
            if seen == Some(node.id()) {
                return;
            }
            seen = Some(node.id());
            for el in node.ancestors().filter(|n| {
                n.is_element()
                    && (n.has_attribute("id") || n.has_attribute("name") || note_element(*n))
            }) {
                if positions.contains_key(&el.range().start) {
                    break;
                }
                positions.insert(el.range().start, (chapter, p));
            }
        }) {
            break;
        }
        positions.clear();
    }
    positions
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

fn align(body: Node, links: &mut [Reference], lines: &[String], skip_ruby: bool) -> bool {
    let mut links = links.iter_mut().peekable();
    walk_text(
        body,
        lines,
        skip_ruby,
        |node, paragraph, byte, start_utf16, len| {
            let pos = node.range().start;
            while links.peek().is_some_and(|link| link.anchor.end <= pos) {
                links.next();
            }
            if let Some(link) = links.peek_mut().filter(|link| link.anchor.contains(&pos)) {
                let span = link.span.get_or_insert(Span {
                    paragraph,
                    bytes: byte..byte,
                    start_utf16,
                });
                if span.paragraph == paragraph {
                    span.bytes.end = byte + len;
                }
            }
        },
    )
}

fn note_text(
    node: Node,
    path: &str,
    entries: &archive::Entries,
    origins: &HashSet<(&str, String)>,
) -> Option<String> {
    let mut body = String::new();
    let mut space = false;
    let mut paragraph = false;
    let mut skip_until = 0;
    let mut remaining = MAX_BODY;
    for n in node.descendants() {
        if n.range().start < skip_until {
            continue;
        }
        if excluded(n) {
            skip_until = n.range().end;
            continue;
        }
        if n.has_tag_name("a") {
            let label: String = n
                .descendants()
                .filter(|n| n.is_text())
                .filter_map(|n| n.text())
                .collect();
            if tokens(n).any(|s| matches!(s, "backlink" | "doc-backlink"))
                || matches!(label.trim(), "↑" | "↩" | "返回" | "返")
                || n.attribute("href")
                    .and_then(|h| destination(path, h, entries))
                    .is_some_and(|d| origins.contains(&d))
            {
                skip_until = n.range().end;
                continue;
            }
        }
        if matches!(
            n.tag_name().name(),
            "p" | "li" | "div" | "br" | "dd" | "blockquote"
        ) {
            paragraph = true;
        }
        if !n.is_text() {
            continue;
        }
        for c in n.text().unwrap_or_default().chars() {
            if c.is_whitespace() {
                space = true;
                continue;
            }
            if (space || paragraph) && !body.is_empty() {
                let sep = if paragraph { "\n\n" } else { " " };
                if remaining <= sep.len() {
                    return Some(body);
                }
                body.push_str(sep);
                remaining -= sep.len();
            }
            paragraph = false;
            space = false;
            body.push(c);
            remaining -= 1;
            if remaining == 0 {
                return Some(body);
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
            if linear && name == "book.opf" {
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
            "SELECT paragraph_index,label,body_text,start_utf16,end_utf16 FROM epub_notes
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
    fn plain_text_uses_existing_paragraphs_and_reimport_only_rebuilds_notes() -> Result<()> {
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
                 FROM spine_items JOIN epub_notes ON spine_items.id=spine_id
                 WHERE spine_items.book_id=? AND title='kept' AND label='𠮷' AND body_text='尾注'",
                [&book],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
        };
        p.db.execute(
            "UPDATE spine_items SET title='kept' WHERE book_id=?",
            [&book],
        )?;
        let current = (r#"["甲 𠮷 乙"]"#.to_owned(), 0, 2, 4);
        assert_eq!(note(&p.db)?, current);
        assert_eq!(p.db.execute("DELETE FROM epub_notes", [])?, 1);
        assert_eq!(import(&mut p, &file, Mode::Link)?, book);
        assert_eq!(note(&p.db)?, current);
        // A pre-upgrade book keeps the original split layout and offsets.
        assert_eq!(p.db.execute("DELETE FROM epub_notes", [])?, 1);
        p.db.execute(
            "UPDATE spine_items SET paragraphs_json=? WHERE book_id=?",
            params![serde_json::to_string(&["甲", "𠮷", "乙"])?, book],
        )?;
        assert_eq!(import(&mut p, &file, Mode::Link)?, book);
        assert_eq!(note(&p.db)?, (r#"["甲","𠮷","乙"]"#.to_owned(), 1, 0, 2));
        p.db.execute("DELETE FROM spine_items WHERE book_id=?", [&book])?;
        assert_eq!(
            p.db.query_row("SELECT count(*) FROM epub_notes", [], |r| r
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
            "SELECT group_concat(label || body_text) FROM epub_notes",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(labels, "yesverified");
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
        let rows=p.db.prepare("SELECT kind,body_text,target_paragraph FROM epub_notes WHERE target_chapter=0 ORDER BY ordinal")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,usize>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows.len(), 6);
        assert_eq!(rows[0], ("footnote".into(), "上\n\n下".into(), 1));
        assert_eq!(rows[1], ("citation".into(), "见书名".into(), 3));
        assert_eq!(rows[2].0, "glossary");
        assert_eq!(rows[3].0, "annotation");
        assert_eq!(rows[4].0, "reference");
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
        let count:usize=p.db.query_row("SELECT count(*) FROM epub_notes WHERE target_chapter=1 AND ((unanchored=1 AND target_paragraph=1) OR (body_text='卷二' AND target_paragraph=2 AND start_utf16=2))",[],|r|r.get(0))?;
        assert_eq!(count, 2);
        Ok(())
    }
    #[test]
    fn limits_references_and_unicode_body_without_truncating_source() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let body = format!(
            r#"<p>{}</p><aside id="fn">{}</aside>"#,
            r##"<a href="#fn">1</a>"##.repeat(1026),
            "𠮷".repeat(16400)
        );
        let file = fixture(dir.path(), &body, "<body/>")?;
        import(&mut p, &file, Mode::Link)?;
        let counts: (usize, usize, usize) = p.db.query_row(
            "SELECT count(*),min(length(body_text)),json_array_length(coalesce(paragraphs_json,ps_inflate(paragraphs_blob)))
             FROM epub_notes JOIN spine_items ON spine_id=spine_items.id",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert_eq!(counts, (1024, 16384, 2));
        let text: String = p.db.query_row(
            "SELECT coalesce(paragraphs_json,ps_inflate(paragraphs_blob)) FROM spine_items",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&text)?,
            ["1".repeat(1026), "𠮷".repeat(16400)]
        );
        Ok(())
    }
}
