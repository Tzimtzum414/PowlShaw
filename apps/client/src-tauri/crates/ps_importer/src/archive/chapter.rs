//! Prefer a chapter-level navigation target, then an actual heading.
use roxmltree::{Document, Node};
use std::collections::HashMap;

const OPS: &str = "http://www.idpf.org/2007/ops";

fn has_type(n: Node, names: &[&str]) -> bool {
    [n.attribute((OPS, "type")), n.attribute("role")]
        .into_iter()
        .flatten()
        .flat_map(str::split_whitespace)
        .any(|t| names.contains(&t.trim_start_matches("doc-")))
}
fn local<'a>(n: Node<'a, '_>) -> &'a str {
    if n.is_element() {
        n.tag_name().name()
    } else {
        ""
    }
}
fn is_heading(name: &str) -> bool {
    matches!(name, "h1" | "h2" | "h3" | "h4" | "h5" | "h6")
}

// A definition can own several paragraphs. Keep it in the reading DOM for
// anchors and endnotes, but never take a title or inline cues from its children.
pub(super) fn definition(n: Node) -> bool {
    if !n.is_element() || crate::epub_notes::noteref(n) {
        return false;
    }
    if crate::publisher_styles::role(n) == Some("footnote") {
        return true;
    }
    if matches!(local(n), "aside" | "li" | "div" | "p" | "dd")
        && let Some(id) = crate::epub_notes::identifier(n)
    {
        let id = id.trim_start_matches(['_', '-']).to_ascii_lowercase();
        if ["fn", "ftn", "edn", "note", "footnote", "endnote"]
            .iter()
            .any(|prefix| {
                id.strip_prefix(prefix).is_some_and(|tail| {
                    let number = tail.trim_start_matches(['-', '_', ':', '.']);
                    number.starts_with(|c: char| c.is_ascii_digit())
                        && number
                            .chars()
                            .all(|c| c.is_ascii_digit() || matches!(c, '-' | '_' | '.'))
                })
            })
        {
            return true;
        }
    }
    [
        n.attribute((OPS, "type")),
        n.attribute("role"),
        n.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_ascii_whitespace)
    .filter(|s| s.len() <= 64)
    .any(|s| {
        let token = s.to_ascii_lowercase().replace('_', "-");
        let token = token
            .trim_start_matches("doc-")
            .trim_start_matches("duokan-");
        matches!(
            token,
            "footnote-content"
                | "endnote-content"
                | "note-content"
                | "zhushi-content"
                | "zhushi-item"
                | "footnote-item"
                | "endnote-item"
                | "annotation"
                | "zhushi"
                | "footnote"
                | "endnote"
                | "rearnote"
        )
    })
}

// An SVG title or a MathML annotation describes an inline
// object. Counting it again can also make a chapter-start anchor look late.
fn chapter_text(n: Node) -> bool {
    n.is_text()
        && !super::synthetic_icon(n)
        && !n.ancestors().any(|a| match local(a) {
            "script" | "style" | "head" | "rt" | "rp" | "rtc" | "img" | "image" => true,
            "title" | "desc" => a.ancestors().any(|p| local(p) == "svg"),
            "annotation" | "annotation-xml" => a.ancestors().any(|p| local(p) == "math"),
            _ => definition(a),
        })
}

fn has_chapter_text(n: Node) -> bool {
    chapter_text(n) && !n.text().unwrap_or_default().trim().is_empty()
}

// The stored paragraph indices include note paragraphs and empty image rows.
// Count visible characters, not DOM paragraphs, before the first body text.
fn first_body_line(body: Node, lines: &[String]) -> Option<usize> {
    let mut leading = 0;
    for n in super::text_nodes(body) {
        if has_chapter_text(n) {
            return lines.iter().position(|line| {
                let len = line.chars().filter(|c| !c.is_whitespace()).count();
                if len > leading {
                    return true;
                }
                leading -= len;
                false
            });
        }
        if n.ancestors().any(definition) {
            leading += n
                .text()
                .unwrap_or_default()
                .chars()
                .filter(|c| !c.is_whitespace())
                .count();
        }
    }
    None
}

fn label(n: Node) -> String {
    if n.descendants()
        .filter(|n| n.is_text())
        .filter_map(|n| n.text())
        .collect::<String>()
        .contains("[黑幕]")
    {
        return "[黑幕]".into();
    }
    let mut title = String::new();
    for d in n.descendants() {
        if d.has_tag_name("br") {
            title.push(' ');
        } else if chapter_text(d) && !d.ancestors().any(|a| local(a) == "sup") {
            title.push_str(d.text().unwrap_or_default());
        }
    }
    title.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn metadata(
    body: Node,
    lines: &[String],
    toc: Option<String>,
    document: Option<String>,
    key: &str,
    index: usize,
    fixed: bool,
) -> serde_json::Value {
    use serde_json::json;
    let first = first_body_line(body, lines);
    let opening = first.map(|i| lines[i].trim()).unwrap_or_default();
    let generated = || ps_db::title_metadata("", index, "generated");
    if opening.contains("[黑幕]") {
        return generated();
    }
    if let Some(h) = body
        .descendants()
        .find(|n| is_heading(local(*n)) && !label(*n).is_empty())
        && !body
            .descendants()
            .take_while(|n| *n != h)
            .any(has_chapter_text)
        && let Some(p) = first
    {
        let name = label(h);
        if name.contains("[黑幕]") {
            return generated();
        }
        let title = toc
            .as_deref()
            .filter(|s| !s.contains("[黑幕]"))
            .unwrap_or(&name);
        return json!({"navigationTitle":title,"source":"heading","display":"existing_heading","headingParagraphIndex":p,"headingLevel":crate::publisher_styles::heading_level(h)});
    }
    if let Some(t) = toc {
        let mut meta = ps_db::title_metadata(&t, index, "toc");
        let normalize = |s: &str| {
            s.chars()
                .filter(|c| c.is_alphanumeric())
                .flat_map(char::to_lowercase)
                .collect::<String>()
        };
        let name = normalize(&t);
        if meta["source"] == "toc"
            && !fixed
            && first.is_some()
            && !name.is_empty()
            && !normalize(opening).starts_with(&name)
        {
            meta["display"] = json!("synthetic_toc");
            meta["independentTitle"] = json!(t);
        }
        return meta;
    }
    if let Some(title) = document {
        return ps_db::title_metadata(&title, index, "document_title");
    }
    if let Some(title) = first.and_then(|i| super::text::opening(&lines[i..])) {
        return ps_db::title_metadata(&title, index, "opening");
    }
    ps_db::title_metadata(key, index, "filename")
}

/// 目录里的一条。`id` 为空表示指向整个文件。
pub(super) struct Entry {
    pub id: String,
    pub label: String,
}
/// 目录项位于章首时才拿来作章名；指向章中间小节的条目不冒充整章标题。
pub(super) fn title_from_toc(doc: &Document, entries: &[Entry]) -> Option<String> {
    let body = doc.descendants().find(|n| local(*n) == "body")?;
    let first = entries.iter().find(|e| !e.label.is_empty())?;
    if first.id.is_empty() {
        return Some(first.label.clone());
    }
    let target = body
        .descendants()
        .find(|n| crate::epub_notes::identifier(*n) == Some(first.id.as_str()))?;
    if target == body {
        return Some(first.label.clone());
    }
    if target.ancestors().any(definition) {
        return None;
    }
    let heading_before = body.descendants().take_while(|n| *n != target).any(|n| {
        is_heading(local(n))
            && !n.ancestors().any(definition)
            && !target.ancestors().any(|a| a == n)
    });
    let text_before = body
        .descendants()
        .take_while(|n| *n != target)
        .any(has_chapter_text);
    (!heading_before && !text_before).then(|| first.label.clone())
}
pub(super) fn toc(
    doc: &Document,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> HashMap<String, Vec<Entry>> {
    let mut out: HashMap<String, Vec<Entry>> = HashMap::new();
    let mut add = |link: Option<&str>, label: String| {
        let link = link.unwrap_or_default();
        let (path, id) = link.split_once('#').unwrap_or((link, ""));
        if let Some(path) = resolve(path) {
            let id = percent_encoding::percent_decode_str(id)
                .decode_utf8_lossy()
                .into_owned();
            out.entry(path).or_default().push(Entry { id, label });
        }
    };
    let mut navs = doc.descendants().filter(|n| local(*n) == "nav");
    if let Some(nav) = navs
        .clone()
        .find(|n| has_type(*n, &["toc"]))
        .or_else(|| navs.next())
    {
        for a in nav.descendants().filter(|n| local(*n) == "a") {
            add(a.attribute("href"), label(a));
        }
    } else {
        for p in doc.descendants().filter(|n| local(*n) == "navPoint") {
            let child = |name| p.children().find(|c| local(*c) == name);
            add(
                child("content").and_then(|c| c.attribute("src")),
                child("navLabel").map(label).unwrap_or_default(),
            );
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heading_skips_image_descriptions_and_formula_annotations() {
        let xml = r#"<h2>※「𠀀，<svg><title>图</title><image href="g"/></svg>。」
            <math><semantics><mi>x</mi><annotation>x</annotation></semantics></math>※</h2>"#;
        let doc = Document::parse(xml).unwrap();
        assert_eq!(label(doc.root_element()), "※「𠀀，。」 x※");
    }

    #[test]
    fn synthetic_icon_does_not_supply_a_title_or_hide_a_chapter_start() {
        let doc = Document::parse(
            r#"<body><span data-ps-note-icon="1">※</span><h1 id="start">※𠀀<span data-ps-note-icon="1">※</span>※</h1></body>"#,
        )
        .unwrap();
        let entries = [Entry {
            id: "start".into(),
            label: "第一章".into(),
        }];
        assert_eq!(title_from_toc(&doc, &entries).as_deref(), Some("第一章"));
        assert_eq!(label(doc.root_element()), "※𠀀※");
    }

    #[test]
    fn toc_anchor_ignores_svg_description_but_counts_real_reference_marks() {
        let entries = [Entry {
            id: "start".into(),
            label: "第一章".into(),
        }];
        for (prefix, expected) in [("", Some("第一章")), ("※", None)] {
            let xml =
                format!(r#"<body><svg><desc>图</desc></svg>{prefix}<h1 id="start">章</h1></body>"#);
            let doc = Document::parse(&xml).unwrap();
            assert_eq!(title_from_toc(&doc, &entries).as_deref(), expected);
        }
    }
}
