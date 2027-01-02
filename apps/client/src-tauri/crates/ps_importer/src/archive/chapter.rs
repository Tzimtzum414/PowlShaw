//! Keep the logical table of contents separate from physical spine titles.
//! Use `toc_tree` per NAV/NCX document, `merge_toc` once per book, and
//! `toc_by_path` only for the physical chapter lookup.
use roxmltree::{Document, Node};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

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
    // A grouping li owns its label, never its nested chapters' labels.
    let nodes = n
        .descendants()
        .take_while(|d| local(n) != "li" || !matches!(local(*d), "ol" | "ul" | "nav"));
    if nodes
        .clone()
        .filter(|n| n.is_text())
        .filter_map(|n| n.text())
        .collect::<String>()
        .contains("[黑幕]")
    {
        return "[黑幕]".into();
    }
    let mut title = String::new();
    for d in nodes {
        if d.has_tag_name("br") {
            title.push(' ');
        } else if chapter_text(d) && !d.ancestors().any(|a| local(a) == "sup") {
            title.push_str(d.text().unwrap_or_default());
        }
    }
    title.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Validate both freshly extracted and stored titles. The caller can supply
/// the book title and repeated document titles once the whole spine is known.
/// In particular, legacy `opening` and `filename` values are never evidence.
pub(super) fn trusted_title<'a>(
    title: &'a str,
    source: &str,
    key: &str,
    excluded: &[&str],
) -> Option<&'a str> {
    let title = title.trim();
    if !matches!(
        source,
        "nav" | "ncx" | "toc" | "heading" | "document_title" | "page_role"
    ) || title.is_empty()
        || title.contains("[黑幕]")
    {
        return None;
    }
    let lower = title.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "untitled"
            | "untitled document"
            | "untitled book"
            | "untitled page"
            | "no title"
            | "unknown"
            | "document"
            | "calibre"
            | "sigil"
            | "sigil_generated"
            | "calibre generated cover"
            | "无标题"
            | "无标题文档"
            | "未命名"
            | "未命名文档"
    ) || lower.starts_with("microsoft word - ")
        || [".html", ".xhtml", ".htm", ".xml", ".epub"]
            .into_iter()
            .any(|ext| lower.ends_with(ext))
    {
        return None;
    }
    if matches!(source, "heading" | "document_title") {
        let file = key.rsplit(['/', '\\']).next().unwrap_or_default();
        let stem = file.rsplit_once('.').map_or(file, |(s, _)| s);
        if title.eq_ignore_ascii_case(stem)
            || excluded
                .iter()
                .any(|s| title.eq_ignore_ascii_case(s.trim()))
        {
            return None;
        }
    }
    Some(title)
}

fn page_role(body: Node) -> Option<&'static str> {
    // Only the page or a leading container may declare the page's role.
    let roles = [
        ("cover", "封面"),
        ("titlepage", "扉页"),
        ("copyright-page", "版权页"),
        ("copyright", "版权声明"),
        ("disclaimer", "声明"),
        ("notice", "书前说明"),
        ("about", "关于本书"),
        ("about-book", "关于本书"),
        ("dedication", "献词"),
        ("epigraph", "题词"),
        ("preface", "前言"),
        ("foreword", "序言"),
        ("acknowledgments", "致谢"),
    ];
    body.descendants()
        .take_while(|n| !has_chapter_text(*n))
        .filter(|n| matches!(local(*n), "body" | "section" | "article" | "div"))
        .find_map(|n| {
            roles
                .iter()
                .find_map(|&(role, name)| has_type(n, &[role]).then_some(name))
        })
}

/// `document` is the caller's book-wide filtered HTML title. Body lines are
/// used only for spoiler protection, heading placement and duplicate display.
pub(super) fn metadata(
    body: Node,
    lines: &[String],
    toc: Option<String>,
    document: Option<String>,
    key: &str,
    index: usize,
    fixed: bool,
) -> Value {
    let first = first_body_line(body, lines);
    let first_line = first.map(|i| lines[i].trim()).unwrap_or_default();
    let generated = || ps_db::title_metadata("", index, "generated");
    if first_line.contains("[黑幕]") {
        return generated();
    }
    let toc = toc
        .as_deref()
        .and_then(|s| trusted_title(s, "toc", key, &[]));
    if let Some(h) = body
        .descendants()
        .take_while(|n| !has_chapter_text(*n))
        .find(|n| is_heading(local(*n)) && !label(*n).is_empty())
        && let Some(p) = first
    {
        let name = label(h);
        if name.contains("[黑幕]") {
            return generated();
        }
        if let Some(title) = toc.or_else(|| trusted_title(&name, "heading", key, &[])) {
            return json!({
                "navigationTitle": title,
                "source": if toc.is_some() { "toc" } else { "heading" },
                "display": "existing_heading",
                "headingParagraphIndex": p,
                "headingLevel": crate::publisher_styles::heading_level(h)
            });
        }
    }
    if let Some(t) = toc {
        let mut meta = ps_db::title_metadata(t, index, "toc");
        let normalize = |s: &str| {
            s.chars()
                .filter(|c| c.is_alphanumeric())
                .flat_map(char::to_lowercase)
                .collect::<String>()
        };
        let name = normalize(t);
        if meta["source"] == "toc"
            && !fixed
            && first.is_some()
            && !name.is_empty()
            && !normalize(first_line).starts_with(&name)
        {
            meta["display"] = json!("synthetic_toc");
            meta["independentTitle"] = json!(t);
        }
        return meta;
    }
    if let Some(title) = document
        .as_deref()
        .and_then(|s| trusted_title(s, "document_title", key, &[]))
    {
        return ps_db::title_metadata(title, index, "document_title");
    }
    if let Some(title) = page_role(body) {
        return ps_db::title_metadata(title, index, "page_role");
    }
    generated()
}

/// 目录里的一条。`id` 为空表示指向整个文件。
pub(super) struct Entry {
    pub id: String,
    pub label: String,
}
/// 目录项位于章首时才拿来作章名；指向章中间小节的条目不冒充整章标题。
pub(super) fn title_from_toc(doc: &Document, entries: &[Entry]) -> Option<String> {
    let body = doc.descendants().find(|n| local(*n) == "body")?;
    let mut start_ids = HashSet::new();
    let mut heading = None;
    for n in body.descendants().take_while(|n| !has_chapter_text(*n)) {
        if !n.is_element() || n.ancestors().any(definition) {
            continue;
        }
        if let Some(h) = heading
            && !n.ancestors().any(|a| a == h)
        {
            break;
        }
        if is_heading(local(n)) {
            heading = Some(n);
        }
        if let Some(id) = crate::epub_notes::identifier(n) {
            start_ids.insert(id);
        }
    }
    entries
        .iter()
        .filter(|e| e.id.is_empty() || start_ids.contains(e.id.as_str()))
        .find_map(|e| trusted_title(&e.label, "toc", "", &[]).map(str::to_owned))
}
/// Preorder is global across documents. Both `order` and `parent` are
/// zero-based indices in the same vector. A root has depth zero.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TocEntry {
    pub order: usize,
    pub parent: Option<usize>,
    pub depth: usize,
    pub label: String,
    /// Resolved ZIP key, absent for a grouping label without a target.
    pub path: Option<String>,
    /// Decoded DOM id, empty for a whole-document target.
    pub fragment: String,
}

fn toc_root<'a, 'input>(doc: &'a Document<'input>) -> Option<Node<'a, 'input>> {
    let mut navs = doc
        .descendants()
        .filter(|n| local(*n) == "nav" && !has_type(*n, &["landmarks", "page-list", "pagelist"]));
    navs.clone()
        .find(|n| has_type(*n, &["toc"]))
        .or_else(|| doc.descendants().find(|n| local(*n) == "navMap"))
        .or_else(|| {
            // Some producers omit epub:type. Never promote a different
            // explicit navigation role just because it appears first.
            navs.find(|n| {
                n.attribute((OPS, "type")).is_none()
                    && matches!(n.attribute("role"), None | Some("navigation"))
            })
        })
}

fn toc_target(
    link: &str,
    current: &str,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> Option<(String, String)> {
    let link = link.trim();
    if link.is_empty() {
        return None;
    }
    let (path, id) = link.split_once('#').unwrap_or((link, ""));
    let path = path.split('?').next()?;
    let path = if path.is_empty() && !current.is_empty() {
        current.to_owned()
    } else {
        resolve(path)?
    };
    let fragment = percent_encoding::percent_decode_str(id)
        .decode_utf8()
        .ok()?;
    Some((path, fragment.into_owned()))
}

/// Pass the current NAV/NCX ZIP key separately so that a bare #id stays
/// in that document. All other paths go through the archive's resolver.
pub(super) fn toc_tree(
    doc: &Document,
    current: &str,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> Vec<TocEntry> {
    let Some(root) = toc_root(doc) else {
        return Vec::new();
    };
    let ncx = local(root) == "navMap";
    let mut out: Vec<TocEntry> = Vec::new();
    // Explicit depth-first stack, including malformed books with deep lists.
    let mut pending = vec![(root, None::<usize>)];
    while let Some((node, mut parent)) = pending.pop() {
        let kind = local(node);
        let item = match kind {
            "navPoint" => {
                let child = |name| node.children().find(|c| local(*c) == name);
                Some((
                    child("content").and_then(|c| c.attribute("src")),
                    child("navLabel").map(label).unwrap_or_default(),
                ))
            }
            "li" | "a" => {
                let anchor = node
                    .descendants()
                    .take_while(|n| !matches!(local(*n), "ol" | "ul" | "nav"))
                    .find(|n| local(*n) == "a");
                let title = anchor.unwrap_or(node);
                let mut text = label(title);
                if text.is_empty() {
                    text = title
                        .attribute("aria-label")
                        .unwrap_or_default()
                        .trim()
                        .to_owned();
                }
                Some((anchor.and_then(|a| a.attribute("href")), text))
            }
            _ => None,
        };
        if let Some((link, name)) = item {
            let target = link.and_then(|s| toc_target(s, current, resolve));
            let (path, fragment) = match target {
                Some((path, id)) => (Some(path), id),
                // A broken link does not become a phantom chapter. Keep its
                // label as a group only if it still owns child entries.
                None if link.is_some()
                    && !node
                        .descendants()
                        .skip(1)
                        .any(|n| matches!(local(n), "li" | "navPoint")) =>
                {
                    continue;
                }
                None => (None, String::new()),
            };
            let order = out.len();
            out.push(TocEntry {
                order,
                parent,
                depth: parent.map_or(0, |i| out[i].depth + 1),
                label: trusted_title(&name, "toc", "", &[])
                    .unwrap_or_default()
                    .to_owned(),
                path,
                fragment,
            });
            parent = Some(order);
        }
        for child in node.children().rev() {
            let descend = if ncx {
                local(child) == "navPoint"
            } else {
                match local(child) {
                    "ol" | "ul" | "li" | "div" | "section" | "p" => true,
                    "a" => parent.is_none(),
                    _ => false,
                }
            };
            if descend {
                pending.push((child, parent));
            }
        }
    }
    out
}

// Match occurrences, not just paths. A volume heading without a link can
// match a corresponding group, but cannot consume its first child's target.
fn toc_matches(nav: &[TocEntry], ncx: &[TocEntry]) -> Vec<Option<usize>> {
    let mut targets = HashMap::<_, Vec<usize>>::new();
    let mut groups = HashMap::<_, Vec<usize>>::new();
    for (i, entry) in nav.iter().enumerate().rev() {
        if let Some(path) = &entry.path {
            targets.entry((path, &entry.fragment)).or_default().push(i);
        } else if !entry.label.is_empty() {
            groups.entry(&entry.label).or_default().push(i);
        }
    }
    ncx.iter()
        .enumerate()
        .map(|(i, entry)| {
            if (entry.path.is_none() || ncx.get(i + 1).is_some_and(|next| next.parent == Some(i)))
                && let Some(group) = groups.get_mut(&entry.label).and_then(Vec::pop)
            {
                return Some(group);
            }
            targets
                .get_mut(&(entry.path.as_ref()?, &entry.fragment))?
                .pop()
        })
        .collect()
}

/// NAV wins on conflicts. Insert NCX-only items before the next shared
/// target and attach them to their mapped parent, even across file changes.
pub(super) fn merge_toc(mut nav: Vec<TocEntry>, mut ncx: Vec<TocEntry>) -> Vec<TocEntry> {
    if nav.is_empty() {
        return ncx;
    }
    if ncx.is_empty() {
        return nav;
    }
    let matches = toc_matches(&nav, &ncx);
    // A flat NAV can be a strict subset of a richer NCX. Keep the latter's
    // structure when all NAV targets occur there in exactly NAV order.
    if nav.iter().all(|n| n.parent.is_none() && n.path.is_some())
        && matches.iter().flatten().copied().eq(0..nav.len())
    {
        for (entry, matched) in ncx.iter_mut().zip(matches) {
            if let Some(i) = matched
                && !nav[i].label.is_empty()
            {
                entry.label = std::mem::take(&mut nav[i].label);
            }
        }
        return ncx;
    }
    let count = nav.len();
    let mut before = vec![Vec::new(); count + 1];
    let mut ids = Vec::with_capacity(ncx.len());
    let mut pending: Vec<usize> = Vec::new();
    let mut previous = None;
    for (mut extra, matched) in ncx.into_iter().zip(matches) {
        if let Some(i) = matched {
            if nav[i].label.is_empty() {
                nav[i].label = extra.label;
            }
            // A flat NCX can fill a hole between two children of the same
            // NAV volume. Avoid moving the missing chapter past the volume.
            if let Some(parent) = nav[i].parent
                && previous == Some(parent)
            {
                for &id in &pending {
                    nav[id].parent.get_or_insert(parent);
                }
            }
            previous = nav[i].parent;
            before[i].append(&mut pending);
            ids.push(i);
        } else {
            extra.parent = extra.parent.map(|p| ids[p]);
            pending.push(nav.len());
            ids.push(nav.len());
            nav.push(extra);
        }
    }
    before[count] = pending;

    // Rebuild preorder rather than inserting into a Vec at every gap. The
    // synthetic root is just an index, never a chapter in the result.
    let root = nav.len();
    let mut children = vec![Vec::new(); root + 1];
    for (i, gap) in before.into_iter().enumerate() {
        for id in gap.into_iter().chain((i < count).then_some(i)) {
            children[nav[id].parent.unwrap_or(root)].push(id);
        }
    }
    let mut out: Vec<TocEntry> = Vec::with_capacity(root);
    let mut stack: Vec<_> = children[root]
        .iter()
        .rev()
        .map(|&i| (i, None::<usize>))
        .collect();
    while let Some((i, parent)) = stack.pop() {
        let order = out.len();
        let entry = &mut nav[i];
        out.push(TocEntry {
            order,
            parent,
            depth: parent.map_or(0, |p| out[p].depth + 1),
            label: std::mem::take(&mut entry.label),
            path: entry.path.take(),
            fragment: std::mem::take(&mut entry.fragment),
        });
        stack.extend(children[i].iter().rev().map(|&c| (c, Some(order))));
    }
    out
}

/// Lossy projection for physical spine titles. Keep the original tree for
/// logical chapters, unlinked parents and cross-document navigation.
pub(super) fn toc_by_path(tree: &[TocEntry]) -> HashMap<String, Vec<Entry>> {
    let mut out: HashMap<String, Vec<Entry>> = HashMap::new();
    for node in tree {
        if let Some(path) = &node.path {
            out.entry(path.clone()).or_default().push(Entry {
                id: node.fragment.clone(),
                label: node.label.clone(),
            });
        }
    }
    out
}

/// Legacy single-document lookup. Its resolver must handle "" for #id.
#[allow(dead_code)]
pub(super) fn toc(
    doc: &Document,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> HashMap<String, Vec<Entry>> {
    toc_by_path(&toc_tree(doc, "", resolve))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(xml: &str) -> Vec<TocEntry> {
        toc_tree(&Document::parse(xml).unwrap(), "OPS/nav.xhtml", &|s| {
            (!s.is_empty()).then(|| format!("OPS/{s}"))
        })
    }

    #[test]
    fn nav_keeps_unlinked_volume_global_order_and_distinct_local_anchors() {
        let nav = tree(
            r##"<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
            <nav epub:type="landmarks"><a href="other.xhtml">开始</a></nav>
            <nav epub:type="page-list"><a href="#p1">1</a></nav>
            <nav epub:type="toc"><ol>
                <li><span>卷<em>一</em></span><ol>
                    <li><a href="#%E7%94%B2">第一章</a><ol>
                        <li><a href="b.xhtml#part">小节</a></li>
                    </ol></li>
                    <li><a href="nav.xhtml?view=1#b">第二章</a></li>
                </ol></li>
                <li><a href="end.xhtml">后记</a></li>
            </ol></nav></body></html>"##,
        );
        let shape: Vec<_> = nav
            .iter()
            .map(|n| (n.order, n.parent, n.depth, n.label.as_str()))
            .collect();
        assert_eq!(
            shape,
            [
                (0, None, 0, "卷一"),
                (1, Some(0), 1, "第一章"),
                (2, Some(1), 2, "小节"),
                (3, Some(0), 1, "第二章"),
                (4, None, 0, "后记"),
            ]
        );
        assert_eq!(nav[0].path, None);
        assert_eq!(nav[1].path.as_deref(), Some("OPS/nav.xhtml"));
        assert_eq!(nav[2].path.as_deref(), Some("OPS/b.xhtml"));
        assert_eq!(nav[2].fragment, "part");
        assert!(nav[4].fragment.is_empty());
        let by_path = toc_by_path(&nav);
        let entries = &by_path["OPS/nav.xhtml"];
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].id, "甲");
        assert_eq!(entries[1].id, "b");
        let body =
            Document::parse(r#"<body><h1 id="甲">甲</h1><h1 id="b">乙</h1></body>"#).unwrap();
        assert_eq!(title_from_toc(&body, entries).as_deref(), Some("第一章"));
        assert_eq!(title_from_toc(&body, &entries[1..]), None);
    }

    #[test]
    fn secondary_navigation_is_never_a_chapter_list() {
        let nav = tree(
            r##"<body xmlns:epub="http://www.idpf.org/2007/ops">
            <nav epub:type="landmarks"><a href="#a">入口</a></nav>
            <nav role="doc-pagelist"><a href="#b">2</a></nav>
            <nav epub:type="page-list" role="navigation"><a href="#c">3</a></nav>
            <nav role="doc-index"><a href="#d">索引</a></nav>
        </body>"##,
        );
        assert!(nav.is_empty());
        let doc = Document::parse(r#"<nav><a href="a.xhtml">序</a></nav>"#).unwrap();
        assert_eq!(toc(&doc, &|s| Some(s.to_owned()))["a.xhtml"][0].label, "序");
    }

    #[test]
    fn ncx_fills_gaps_and_labels_without_replacing_nav_or_losing_parents() {
        let nav = tree(
            r#"<nav role="doc-toc"><ol><li>第一卷<ol>
            <li><a href="a.xhtml#one">甲</a></li>
            <li><a href="a.xhtml#three"></a></li>
        </ol></li><li><a href="after.xhtml">跋</a></li></ol></nav>"#,
        );
        let ncx = tree(
            r#"<ncx><navMap>
            <navPoint><navLabel><text>第一卷</text></navLabel>
                <navPoint><navLabel><text>旧甲</text></navLabel><content src="a.xhtml#one"/>
                    <navPoint><navLabel><text>节</text></navLabel><content src="b.xhtml#s"/></navPoint>
                </navPoint>
                <navPoint><navLabel><text>乙</text></navLabel><content src="a.xhtml#two"/></navPoint>
                <navPoint><navLabel><text>丙</text></navLabel><content src="a.xhtml#three"/></navPoint>
            </navPoint>
        </navMap><pageList><pageTarget><content src="a.xhtml#page"/></pageTarget></pageList></ncx>"#,
        );
        assert_eq!((ncx[2].depth, ncx[2].parent), (2, Some(1)));
        let merged = merge_toc(nav, ncx);
        assert_eq!(
            merged.iter().map(|n| n.label.as_str()).collect::<Vec<_>>(),
            ["第一卷", "甲", "节", "乙", "丙", "跋"]
        );
        assert_eq!(merged[2].parent, Some(1));
        assert_eq!(merged[3].parent, Some(0));
        assert_eq!(merged[3].fragment, "two");
        assert_eq!(merged[5].parent, None);
        for (i, n) in merged.iter().enumerate() {
            assert_eq!(n.order, i);
            assert_eq!(n.depth, n.parent.map_or(0, |p| merged[p].depth + 1));
        }
    }

    #[test]
    fn partial_flat_nav_can_inherit_ncx_hierarchy() {
        let nav = tree(r#"<nav role="doc-toc"><a href="x.xhtml#b">新乙</a></nav>"#);
        let ncx = tree(
            r#"<navMap><navPoint><navLabel><text>上卷</text></navLabel>
            <navPoint><navLabel><text>甲</text></navLabel><content src="x.xhtml#a"/></navPoint>
            <navPoint><navLabel><text>乙</text></navLabel><content src="x.xhtml#b"/></navPoint>
        </navPoint></navMap>"#,
        );
        let merged = merge_toc(nav, ncx);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[2].label, "新乙");
        assert_eq!(merged[2].parent, Some(0));
    }

    #[test]
    fn flat_ncx_supplements_a_volume_without_promoting_broken_links() {
        let xml = r#"<nav role="doc-toc"><ol><li><span>卷</span><ol>
            <li><a href="x.xhtml#a">甲</a></li>
            <li><a href="missing.xhtml">失效</a></li>
            <li><a href="x.xhtml#c">丙</a></li>
        </ol></li></ol></nav>"#;
        let nav = toc_tree(&Document::parse(xml).unwrap(), "OPS/nav.xhtml", &|s| {
            (s == "x.xhtml").then(|| format!("OPS/{s}"))
        });
        let ncx = tree(
            r#"<navMap>
            <navPoint><content src="x.xhtml#a"/></navPoint>
            <navPoint><navLabel><text>乙</text></navLabel><content src="x.xhtml#b"/></navPoint>
            <navPoint><content src="x.xhtml#c"/></navPoint>
        </navMap>"#,
        );
        let merged = merge_toc(nav, ncx);
        assert_eq!(merged.len(), 4);
        assert_eq!(merged[2].label, "乙");
        assert!(merged[1..].iter().all(|n| n.parent == Some(0)));
    }

    #[test]
    fn invalid_anchors_do_not_hide_the_first_real_heading_or_override_spoilers() {
        let doc =
            Document::parse(r#"<body><aside id="fn1">脚注</aside><h2 id="real">题头</h2></body>"#)
                .unwrap();
        let entries = ["fn1", "lost", "real"].map(|id| Entry {
            id: id.into(),
            label: id.into(),
        });
        assert_eq!(title_from_toc(&doc, &entries).as_deref(), Some("real"));
        let lines = ["脚注".into(), "题头".into()];
        let meta = metadata(doc.root_element(), &lines, None, None, "x.xhtml", 0, false);
        assert_eq!(meta["headingParagraphIndex"], 1);
        let doc = Document::parse("<body><p>[黑幕]内容</p></body>").unwrap();
        let meta = metadata(
            doc.root_element(),
            &["[黑幕]内容".into()],
            Some("目录标题".into()),
            None,
            "x.xhtml",
            0,
            false,
        );
        assert_eq!(meta, ps_db::title_metadata("", 0, "generated"));
    }

    #[test]
    fn prose_and_legacy_openings_are_never_titles() {
        let prose = "这是书里的普通正文，没有任何标题标记。".repeat(4);
        let xml = format!("<body><p>{prose}</p><h2>后面的小节</h2></body>");
        let doc = Document::parse(&xml).unwrap();
        let meta = metadata(
            doc.root_element(),
            std::slice::from_ref(&prose),
            None,
            None,
            "text/part.xhtml",
            6,
            false,
        );
        assert_eq!(meta, ps_db::title_metadata("", 6, "generated"));
        for len in [24, 50] {
            let excerpt = prose.chars().take(len).collect::<String>();
            assert_ne!(meta["navigationTitle"].as_str(), Some(excerpt.as_str()));
            assert!(trusted_title(&excerpt, "opening", "", &[]).is_none());
        }
    }

    #[test]
    fn title_priority_and_display_flags_respect_explicit_evidence() {
        let doc = Document::parse(r#"<body role="doc-dedication"><h1>题头</h1></body>"#).unwrap();
        let lines = ["题头".to_owned()];
        let choose = |toc| {
            metadata(
                doc.root_element(),
                &lines,
                toc,
                Some("页名".into()),
                "x.xhtml",
                0,
                false,
            )
        };
        let meta = choose(Some("目录名".into()));
        assert_eq!(meta["navigationTitle"], "目录名");
        assert_eq!(meta["display"], "existing_heading");
        assert_eq!(meta["headingParagraphIndex"], 0);
        assert_eq!(choose(None)["navigationTitle"], "题头");

        let doc = Document::parse(r#"<body role="doc-dedication"><p>给你</p></body>"#).unwrap();
        let lines = ["给你".to_owned()];
        let choose = |toc, document, fixed| {
            metadata(
                doc.root_element(),
                &lines,
                toc,
                document,
                "Text/part1.xhtml",
                0,
                fixed,
            )
        };
        assert_eq!(
            choose(None, Some("页名".into()), false)["navigationTitle"],
            "页名"
        );
        for bad in ["part1.xhtml", "part1", "Untitled", "Sigil", "无标题文档"] {
            let meta = choose(None, Some(bad.into()), false);
            assert_eq!(meta["navigationTitle"], "献词");
            assert_eq!(meta["source"], "page_role");
        }
        assert!(trusted_title("全书名", "document_title", "", &["全书名"]).is_none());
        assert_eq!(
            choose(Some("序".into()), None, false)["display"],
            "synthetic_toc"
        );
        assert_eq!(choose(Some("序".into()), None, true)["display"], "none");
        assert_eq!(choose(Some("给你".into()), None, false)["display"], "none");
    }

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
