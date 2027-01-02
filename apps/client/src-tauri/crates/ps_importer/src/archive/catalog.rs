//! Logical EPUB contents. Spine order and navigation order are independent.
//! Targets use zero-based spine/paragraph indices and offsets in UTF-16 code units.

use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReaderTocTarget {
    pub chapter_key: String,
    pub chapter_index: i64,
    pub paragraph_index: Option<i64>,
    pub start_utf16: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReaderTocNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub order: i64,
    pub depth: i64,
    pub kind: String,
    pub role: Option<String>,
    pub title: String,
    pub title_source: String,
    pub target: Option<ReaderTocTarget>,
    /// Exclusive start of the next item outside this subtree, if known.
    pub end_target: Option<ReaderTocTarget>,
    pub fragment: Option<String>,
    pub count_as_chapter: bool,
    pub default_collapsed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReaderCatalog {
    pub version: u32,
    pub generation: i64,
    pub chapter_count: i64,
    pub nodes: Vec<ReaderTocNode>,
}

impl ReaderTocTarget {
    fn to_json(&self) -> Value {
        json!({
            "chapterKey": self.chapter_key, "chapterIndex": self.chapter_index,
            "paragraphIndex": self.paragraph_index, "startUtf16": self.start_utf16,
        })
    }
}

impl From<&ReaderCatalog> for Value {
    fn from(catalog: &ReaderCatalog) -> Self {
        catalog.to_json()
    }
}

impl ReaderCatalog {
    pub fn to_json(&self) -> Value {
        let nodes: Vec<_> = self
            .nodes
            .iter()
            .map(|n| {
                json!({
                    "id": n.id, "parentId": n.parent_id, "order": n.order, "depth": n.depth,
                    "kind": n.kind, "role": n.role, "title": n.title, "titleSource": n.title_source,
                    "target": n.target.as_ref().map(ReaderTocTarget::to_json),
                    "endTarget": n.end_target.as_ref().map(ReaderTocTarget::to_json),
                    "fragment": n.fragment, "countAsChapter": n.count_as_chapter,
                    "defaultCollapsed": n.default_collapsed,
                })
            })
            .collect();
        json!({
            "version": self.version, "generation": self.generation,
            "chapterCount": self.chapter_count, "nodes": nodes,
        })
    }
}

/// Physical spine item, including pages that are absent from the navigation.
/// `title_meta` is the output of chapter::metadata. Body lines are never needed.
#[derive(Clone, Copy, Debug)]
pub struct CatalogPage<'a> {
    pub chapter_key: &'a str,
    pub title_meta: &'a Value,
    pub role: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NavSource {
    Nav,
    Ncx,
}

/// One item in source preorder. A non-linking group has no target. Parent indices
/// refer to the original navigation slice, before any filtering or grouping.
#[derive(Clone, Debug)]
pub struct NavEntry<'a> {
    pub parent_index: Option<usize>,
    pub title: &'a str,
    pub source: NavSource,
    pub target: Option<ReaderTocTarget>,
    pub fragment: Option<&'a str>,
    pub role: Option<&'a str>,
}

impl CatalogPage<'_> {
    fn role(&self) -> Option<&str> {
        self.role
            .or_else(|| self.title_meta["pageRole"].as_str())
            .or_else(|| self.title_meta["role"].as_str())
            .or_else(|| {
                let (title, source) = self.title();
                let role = page_role(title)?;
                (source == "page_role" || role == "toc").then_some(role)
            })
    }

    fn title(&self) -> (&str, &'static str) {
        let title = clean(
            self.title_meta["navigationTitle"]
                .as_str()
                .unwrap_or_default(),
        );
        // "opening" may be a literal excerpt. Never reuse it, even if it looks
        // like a number. A filename or an arbitrary document title is not a heading.
        match self.title_meta["source"].as_str() {
            Some("heading") if !non_title(title) => (title, "heading"),
            Some("nav" | "toc") => (title, "nav"),
            Some("ncx") => (title, "ncx"),
            Some("page_role") => (title, "page_role"),
            Some("inferred" | "document_title") if structural_title(title) => (title, "inferred"),
            _ => ("", "generated"),
        }
    }
}

fn clean(s: &str) -> &str {
    if s.contains("[黑幕]") { "" } else { s.trim() }
}

// Accept only a complete ordinal. Limit decimal, Chinese and canonical Roman
// numbers to three decimal places so years and list punctuation do not match.
fn ordinal(s: &str) -> bool {
    let s = s.trim();
    let s = s
        .strip_prefix('（')
        .and_then(|n| n.strip_suffix('）'))
        .or_else(|| s.strip_prefix('(').and_then(|n| n.strip_suffix(')')))
        .unwrap_or(s)
        .trim();
    if s.is_empty() || s.len() > 15 {
        return false;
    }
    if s.bytes().all(|c| c.is_ascii_digit()) {
        return s.len() <= 3 && !s.starts_with('0');
    }
    const DIGITS: &str = "一二三四五六七八九";
    let digit = |n: &str| n.chars().count() == 1 && DIGITS.contains(n);
    if digit(s) {
        return true;
    }
    let tens = |n: &str| {
        n.split_once('十')
            .is_some_and(|(a, b)| (a.is_empty() || digit(a)) && (b.is_empty() || digit(b)))
    };
    if tens(s)
        || s.split_once('百').is_some_and(|(a, b)| {
            digit(a) && (b.is_empty() || tens(b) || b.strip_prefix('零').is_some_and(digit))
        })
    {
        return true;
    }
    // Consume each place once. For example, IV is valid, IIII and IC are not.
    let roman = s.to_ascii_uppercase();
    let mut rest = roman.as_str();
    for place in [
        ["CM", "CD", "DCCC", "DCC", "DC", "D", "CCC", "CC", "C"],
        ["XC", "XL", "LXXX", "LXX", "LX", "L", "XXX", "XX", "X"],
        ["IX", "IV", "VIII", "VII", "VI", "V", "III", "II", "I"],
    ] {
        if let Some(suffix) = place.iter().find_map(|prefix| rest.strip_prefix(*prefix)) {
            rest = suffix;
        }
    }
    rest.is_empty()
}

fn non_title(s: &str) -> bool {
    let year = s.strip_suffix('年').unwrap_or(s);
    (year.chars().count() == 4
        && year
            .chars()
            .all(|c| "0123456789一二三四五六七八九〇零".contains(c)))
        || s.contains(['=', '＝'])
        || (s.contains(['+', '×', '÷', '*', '/'])
            && s.chars()
                .all(|c| c.is_ascii_digit() || "+-×÷*/.() ".contains(c)))
        || s.split_once(['.', '、', '．', ')', '）'])
            .is_some_and(|(prefix, _)| ordinal(prefix))
}

fn numbered(s: &str, unit: char) -> bool {
    s.strip_prefix('第')
        .and_then(|n| n.split_once(unit))
        .is_some_and(|(n, _)| ordinal(n))
}

fn structural_title(s: &str) -> bool {
    numbered(s, '章') || numbered(s, '卷') || numbered(s, '部') || page_role(s).is_some()
}

fn page_role(s: &str) -> Option<&'static str> {
    match s.to_ascii_lowercase().as_str() {
        "目录" | "目錄" | "目次" | "目录页" | "contents" | "table of contents" | "toc" => {
            Some("toc")
        }
        "正文" => Some("volume"),
        "封面" | "cover" => Some("cover"),
        "扉页" | "titlepage" => Some("titlepage"),
        "题词" | "epigraph" => Some("epigraph"),
        "致谢" | "acknowledgments" => Some("acknowledgments"),
        "关于本书" | "關於本書" | "about this book" => Some("about"),
        "声明" | "聲明" | "版权声明" | "版权页" | "copyright" | "disclaimer" => {
            Some("copyright")
        }
        "书前说明" | "書前說明" => Some("notice"),
        "献词" | "獻詞" | "献辞" | "dedication" => Some("dedication"),
        "书前内容" | "frontmatter" => Some("frontmatter"),
        "序" | "序言" | "前言" | "序章" | "preface" | "foreword" => Some("preface"),
        "附录" | "附錄" | "appendix" => Some("appendix"),
        _ => None,
    }
}

fn front_title(role: &str) -> Option<&'static str> {
    match role {
        "cover" => Some("封面"),
        "titlepage" => Some("扉页"),
        "epigraph" => Some("题词"),
        "about" | "about_book" => Some("关于本书"),
        "copyright" | "copyright-page" | "disclaimer" | "statement" => Some("声明"),
        "notice" | "front_note" => Some("书前说明"),
        "dedication" => Some("献词"),
        "frontmatter" => Some("书前内容"),
        _ => None,
    }
}

struct Item<'a> {
    title: String,
    source: &'static str,
    role: Option<&'a str>,
    target: Option<ReaderTocTarget>,
    fragment: Option<&'a str>,
}

#[derive(Default)]
struct Builder {
    nodes: Vec<ReaderTocNode>,
    active_chapter: Option<usize>,
    front_group: Option<usize>,
}

impl Builder {
    fn push(&mut self, parent: Option<usize>, kind: &'static str, item: Item<'_>) -> usize {
        let order = self.nodes.len();
        let parent = parent.map(|i| &self.nodes[i]);
        let node = ReaderTocNode {
            id: format!("toc-{order}"),
            parent_id: parent.map(|p| p.id.clone()),
            order: order as i64,
            depth: parent.map_or(0, |p| p.depth + 1),
            kind: kind.to_owned(),
            role: item.role.map(str::to_owned),
            title: item.title,
            title_source: item.source.to_owned(),
            target: item.target,
            end_target: None,
            fragment: item
                .fragment
                .map(|s| s.trim_start_matches('#'))
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            count_as_chapter: kind == "chapter" && item.source != "continuation",
            default_collapsed: kind == "frontmatter",
        };
        self.nodes.push(node);
        order
    }

    fn front(&mut self, parent: Option<usize>) -> usize {
        if let Some(p) = parent.filter(|&i| self.nodes[i].kind == "frontmatter") {
            return p;
        }
        if let Some(group) = self.front_group
            && self.nodes[group].parent_id.as_deref() == parent.map(|i| self.nodes[i].id.as_str())
        {
            return group;
        }
        let group = self.push(
            parent,
            "frontmatter",
            Item {
                title: "书前内容".to_owned(),
                role: Some("frontmatter"),
                source: "page_role",
                target: None,
                fragment: None,
            },
        );
        self.front_group = Some(group);
        group
    }

    // Return the visible ancestor for any descendants of a suppressed TOC item.
    fn add(&mut self, mut parent: Option<usize>, mut item: Item<'_>) -> Option<usize> {
        let detected = page_role(&item.title);
        if matches!(item.role, Some("toc" | "doc-toc" | "contents")) || detected == Some("toc") {
            return parent;
        }
        let role = match (item.role, detected) {
            (Some("preface" | "foreword"), _) | (_, Some("preface")) => "preface",
            (None | Some("frontmatter" | "body" | "bodymatter"), Some(r)) => r,
            (r, _) => r.unwrap_or_default(),
        };
        if !role.is_empty() {
            item.role = Some(role);
        }
        if role == "frontmatter" && (item.target.is_none() || detected == Some("frontmatter")) {
            self.active_chapter = None;
            if item.title.is_empty() {
                item.title = "书前内容".to_owned();
                item.source = "page_role";
            }
            let group = self.push(parent, "frontmatter", item);
            self.front_group = Some(group);
            return Some(group);
        }
        if let Some(label) = front_title(role) {
            self.active_chapter = None;
            if item.title.is_empty() {
                item.title = label.to_owned();
                item.source = "page_role";
            }
            let group = self.front(parent);
            return Some(self.push(Some(group), "auxiliary", item));
        }
        self.front_group = None;
        if item.title.is_empty() {
            item.title = match role {
                "preface" => "前言",
                "appendix" => "附录",
                "acknowledgments" => "致谢",
                _ => "",
            }
            .to_owned();
            item.source = "page_role";
        }
        if item.title.is_empty() {
            if let Some(p) = parent.or(self.active_chapter) {
                item.title = if self.nodes[p].title_source == "continuation" {
                    self.nodes[p].title.clone()
                } else {
                    format!("{}（续）", self.nodes[p].title)
                };
                item.source = "continuation";
                return Some(self.push(Some(p), "auxiliary", item));
            }
            let n = item
                .target
                .as_ref()
                .map_or(self.nodes.len() as i64, |t| t.chapter_index)
                + 1;
            item.title = format!("未命名章节 {n}");
            item.source = "generated";
        }

        // Only an unparented standalone ordinal may borrow the current chapter.
        // An explicit volume/section boundary must never borrow the preceding one.
        if parent.is_none()
            && ordinal(&item.title)
            && matches!(role, "" | "body" | "bodymatter" | "chapter")
        {
            parent = self.active_chapter;
        }
        let kind = match role {
            "volume" | "part" => "volume",
            "preface" => "preface",
            "appendix" => "appendix",
            "auxiliary" | "acknowledgments" => "auxiliary",
            "section" => "section",
            "subsection" => "subsection",
            _ if item.target.is_none() && (role == "chapter" || numbered(&item.title, '章')) => {
                "chapter"
            }
            _ if item.target.is_none()
                || numbered(&item.title, '卷')
                || numbered(&item.title, '部') =>
            {
                "volume"
            }
            _ => match parent.map(|p| self.nodes[p].kind.as_str()) {
                Some("section" | "subsection") => "subsection",
                Some("frontmatter" | "auxiliary") => "auxiliary",
                Some("volume") | None => "chapter",
                _ => "section",
            },
        };
        let active = kind == "chapter" && !ordinal(&item.title) && item.source != "generated";
        let index = self.push(parent, kind, item);
        if active {
            self.active_chapter = Some(index);
        } else if !matches!(kind, "section" | "subsection") {
            self.active_chapter = None;
        }
        Some(index)
    }

    fn page(&mut self, index: usize, page: CatalogPage<'_>) {
        let (title, source) = page.title();
        let paragraph_index = page.title_meta["headingParagraphIndex"]
            .as_i64()
            .filter(|&n| n >= 0);
        self.add(
            None,
            Item {
                title: title.to_owned(),
                source,
                role: page.role(),
                fragment: None,
                target: Some(ReaderTocTarget {
                    chapter_key: page.chapter_key.to_owned(),
                    chapter_index: index as i64,
                    paragraph_index,
                    start_utf16: paragraph_index.map(|_| 0),
                }),
            },
        );
    }

    fn finish(mut self, generation: i64) -> ReaderCatalog {
        // A chapter's range includes its sections and all continuation pages.
        // Unlinked grouping nodes do not constitute a reading boundary.
        let mut following: Vec<(i64, Option<usize>)> = Vec::new();
        let mut next_start = None;
        for i in (0..self.nodes.len()).rev() {
            let depth = self.nodes[i].depth;
            while following.last().is_some_and(|&(d, _)| d > depth) {
                following.pop();
            }
            let end = following
                .last()
                .and_then(|&(_, p)| p)
                .and_then(|p| self.nodes[p].target.clone());
            self.nodes[i].end_target = end;
            if self.nodes[i].target.is_some() {
                next_start = Some(i);
            }
            if following.last().is_some_and(|&(d, _)| d == depth) {
                following.pop();
            }
            following.push((depth, next_start));
        }
        ReaderCatalog {
            version: 1,
            generation,
            chapter_count: self.nodes.iter().filter(|n| n.count_as_chapter).count() as i64,
            nodes: self.nodes,
        }
    }
}

/// Prefer the supplied NAV or NCX preorder. Insert unlinked physical pages after
/// their preceding spine item's last anchor. No sorting by href or fragment.
pub fn build_catalog(
    generation: i64,
    spine: &[CatalogPage<'_>],
    navigation: &[NavEntry<'_>],
) -> ReaderCatalog {
    let mut builder = Builder::default();
    let mut last = vec![None; spine.len()];
    let linked = |t: &ReaderTocTarget| {
        let index = usize::try_from(t.chapter_index).ok()?;
        let page = spine.get(index)?;
        (!page.chapter_key.trim().is_empty()
            && page.chapter_key == t.chapter_key
            && t.paragraph_index.is_none_or(|p| p >= 0)
            && t.start_utf16.is_none_or(|s| s >= 0))
        .then_some(index)
    };
    for (i, entry) in navigation.iter().enumerate() {
        if let Some(index) = entry.target.as_ref().and_then(linked) {
            last[index] = Some(i);
        }
    }
    let gaps = |builder: &mut Builder, start: usize| {
        for i in start..spine.len() {
            if last[i].is_some() {
                break;
            }
            if !spine[i].chapter_key.trim().is_empty() {
                builder.page(i, spine[i]);
            }
        }
    };
    gaps(&mut builder, 0);
    let mut visible: Vec<Option<usize>> = Vec::with_capacity(navigation.len());
    for (i, entry) in navigation.iter().enumerate() {
        // Only previously emitted nodes may become parents. Forward, self and
        // out-of-range references cannot create cycles or dangling parent ids.
        let parent = entry
            .parent_index
            .and_then(|p| visible.get(p).copied().flatten());
        let index = entry.target.as_ref().and_then(linked);
        if entry.target.is_some() && index.is_none() {
            visible.push(parent);
            continue;
        }
        let page = index.map(|i| &spine[i]);
        let mut title = clean(entry.title);
        let mut source = match entry.source {
            NavSource::Nav => "nav",
            NavSource::Ncx => "ncx",
        };
        if title.is_empty()
            && let Some(page) = page
        {
            (title, source) = page.title();
        }
        // A page-wide role cannot override a distinct named fragment.
        let role = entry.role.or_else(|| {
            page.filter(|_| entry.fragment.is_none_or(str::is_empty))
                .and_then(CatalogPage::role)
        });
        visible.push(builder.add(
            parent,
            Item {
                title: title.to_owned(),
                source,
                role,
                target: entry.target.clone(),
                fragment: entry.fragment,
            },
        ));
        if let Some(index) = index
            && last[index] == Some(i)
        {
            gaps(&mut builder, index + 1);
        }
    }
    builder.finish(generation)
}

#[cfg(test)]
mod tests {
    use super::super::{Chapter, chapter};
    use super::*;
    use std::collections::HashMap;

    // Supply the same resolved inputs as archive::logical_catalog, without a database.
    fn build_for_chapters(
        generation: i64,
        chapters: &[Chapter],
        tree: &[chapter::TocEntry],
        source: NavSource,
        resolve: impl Fn(usize, &str) -> Option<(i64, i64)>,
    ) -> ReaderCatalog {
        let spine: Vec<_> = chapters
            .iter()
            .map(|ch| CatalogPage {
                chapter_key: &ch.key,
                title_meta: &ch.title_meta,
                role: None,
            })
            .collect();
        let mut by_path = HashMap::new();
        for (i, page) in spine.iter().enumerate() {
            by_path.entry(page.chapter_key).or_insert(i);
        }
        let mut navigation = Vec::with_capacity(tree.len());
        let mut parents: HashMap<usize, Option<usize>> = HashMap::new();
        for entry in tree {
            let parent_index = entry
                .parent
                .and_then(|p| parents.get(&p).copied().flatten());
            let fragment = (!entry.fragment.is_empty()).then_some(entry.fragment.as_str());
            let target = if let Some(path) = entry.path.as_deref() {
                let Some(&i) = by_path.get(path) else {
                    parents.insert(entry.order, parent_index);
                    continue;
                };
                let at = fragment.and_then(|id| resolve(i, id));
                Some(ReaderTocTarget {
                    chapter_key: path.to_owned(),
                    chapter_index: i as i64,
                    paragraph_index: at.map(|p| p.0),
                    start_utf16: at.map(|p| p.1),
                })
            } else {
                None
            };
            parents.insert(entry.order, Some(navigation.len()));
            navigation.push(NavEntry {
                parent_index,
                title: &entry.label,
                source,
                target,
                fragment,
                role: None,
            });
        }
        build_catalog(generation, &spine, &navigation)
    }

    fn pages(titles: &[&str]) -> Vec<Chapter> {
        titles
            .iter()
            .enumerate()
            .map(|(i, title)| Chapter {
                key: format!("{i}.xhtml"),
                title_meta: json!({"source":"heading", "navigationTitle":title}),
                ..Chapter::default()
            })
            .collect()
    }

    fn from_pages(chapters: &[Chapter]) -> ReaderCatalog {
        build_for_chapters(7, chapters, &[], NavSource::Nav, |_, _| None)
    }

    fn assert_tree(catalog: &ReaderCatalog) {
        let mut depths: HashMap<String, i64> = HashMap::new();
        for (i, n) in catalog.nodes.iter().enumerate() {
            assert_eq!(n.order, i as i64);
            let depth = n.parent_id.as_ref().map_or(0, |p| depths[p] + 1);
            assert_eq!(n.depth, depth);
            assert!(depths.insert(n.id.clone(), depth).is_none());
        }
    }

    #[test]
    fn no_chapter_limit_or_fabricated_ordinals() {
        let mut chapters = pages(&[""; 31]);
        for (i, ch) in chapters.iter_mut().enumerate() {
            ch.title_meta["navigationTitle"] = json!(format!("第{}章 正文", i + 1));
        }
        let long = from_pages(&chapters);
        assert_eq!(long.chapter_count, 31);
        assert_eq!(long.nodes[30].title, "第31章 正文");
        assert_tree(&long);

        let titles = [
            "第一章 凯特尔",
            "二",
            "第二章 贺克玛",
            "四",
            "五",
            "六",
            "第三章 比纳",
            "八",
        ];
        let catalog = from_pages(&pages(&titles));
        assert_tree(&catalog);
        assert_eq!(catalog.chapter_count, 3);
        let nodes = &catalog.nodes;
        assert_eq!(
            nodes.iter().map(|n| n.title.as_str()).collect::<Vec<_>>(),
            titles
        );
        for (child, parent) in [(1, 0), (3, 2), (4, 2), (5, 2), (7, 6)] {
            assert_eq!(nodes[child].kind, "section");
            assert_eq!(nodes[child].parent_id.as_ref(), Some(&nodes[parent].id));
            assert!(!nodes[child].count_as_chapter);
        }
    }

    #[test]
    fn standalone_book_and_conservative_number_recognition() {
        let catalog = from_pages(&pages(&["一", "二", "三"]));
        assert_eq!(catalog.chapter_count, 3);
        assert!(
            catalog
                .nodes
                .iter()
                .all(|n| n.depth == 0 && n.kind == "chapter")
        );
        for title in ["（一）", "1", "I", "IV", "(十二)", "一百零二"] {
            assert!(ordinal(title), "{title}");
        }
        for title in [
            "",
            "2024",
            "二〇二五",
            "1.",
            "一、事项",
            "1+2",
            "I = U/R",
            "IIII",
        ] {
            assert!(!ordinal(title), "{title}");
        }
        let catalog = from_pages(&pages(&["第一章", "2024", "一、事项", "x=1", "1+2"]));
        assert_eq!(catalog.chapter_count, 1);
        assert!(
            catalog.nodes[1..]
                .iter()
                .all(|n| n.title_source == "continuation")
        );
    }

    #[test]
    fn source_hierarchy_and_utf16_anchors_survive_in_one_xhtml() {
        let xml = r#"<nav><ol><li><span>第一卷</span><ol>
            <li><a href="0.xhtml#z">第一章</a><ol>
            <li><a href="0.xhtml#b">二</a><ol>
            <li><a href="0.xhtml#a">I</a></li></ol></li>
            <li><a href="0.xhtml#end">四</a></li></ol></li>
            </ol></li></ol></nav>"#;
        let doc = roxmltree::Document::parse(xml).unwrap();
        let tree = chapter::toc_tree(&doc, "nav.xhtml", &|p| Some(p.to_owned()));
        let catalog = build_for_chapters(
            9,
            &pages(&["第一章"]),
            &tree,
            NavSource::Nav,
            |_, id| match id {
                "z" => Some((0, 0)),
                "b" => Some((1, 0)),
                "a" => Some((1, 2)),
                _ => None,
            },
        );
        assert_tree(&catalog);
        assert_eq!(catalog.chapter_count, 1);
        let nodes = &catalog.nodes;
        assert_eq!(nodes.len(), 5);
        assert_eq!(nodes[0].kind, "volume");
        assert_eq!(nodes[3].kind, "subsection");
        assert_eq!(nodes[3].parent_id.as_ref(), Some(&nodes[2].id));
        assert_eq!(nodes[2].end_target, nodes[4].target);
        assert_eq!(nodes[4].target.as_ref().unwrap().paragraph_index, None);
        let dto = catalog.to_json();
        assert_eq!(dto["version"], 1);
        assert_eq!(dto["generation"], 9);
        assert_eq!(dto["chapterCount"], 1);
        let sub = &dto["nodes"][3];
        assert_eq!(
            sub["target"],
            json!({
                "chapterKey": "0.xhtml", "chapterIndex": 0, "paragraphIndex": 1, "startUtf16": 2
            })
        );
        assert_eq!(sub["fragment"], "a");
        assert_eq!(sub["titleSource"], "nav");
        for field in [
            "role",
            "parentId",
            "endTarget",
            "countAsChapter",
            "defaultCollapsed",
        ] {
            assert!(sub.get(field).is_some(), "{field}");
        }
    }

    #[test]
    fn unlinked_spine_pages_extend_ncx_chapter_without_body_excerpts() {
        let mut chapters = pages(&["", "", "", ""]);
        let excerpt: String = "这是普通正文的开头一段话即使刚好取了二十四个字也不应该显示在目录中"
            .chars()
            .take(24)
            .collect();
        chapters[1].title_meta = json!({"source":"opening","navigationTitle":excerpt});
        chapters[1].lines.push(excerpt.clone());
        chapters[2].title_meta = json!({"source":"filename","navigationTitle":"2.xhtml"});
        let xml = r#"<navMap>
          <navPoint><navLabel><text>第一章</text></navLabel><content src="0.xhtml"/></navPoint>
          <navPoint><navLabel><text>第二章</text></navLabel><content src="3.xhtml"/></navPoint>
        </navMap>"#;
        let doc = roxmltree::Document::parse(xml).unwrap();
        let tree = chapter::toc_tree(&doc, "toc.ncx", &|p| Some(p.to_owned()));
        let catalog = build_for_chapters(3, &chapters, &tree, NavSource::Ncx, |_, _| None);
        assert_tree(&catalog);
        assert_eq!(catalog.chapter_count, 2);
        let nodes = &catalog.nodes;
        assert_eq!(nodes[0].title_source, "ncx");
        assert_eq!(nodes[0].end_target, nodes[3].target);
        for n in &nodes[1..3] {
            assert_eq!(n.title, "第一章（续）");
            assert_eq!(n.title_source, "continuation");
            assert_eq!(n.parent_id.as_ref(), Some(&nodes[0].id));
            assert!(!n.count_as_chapter);
        }
        assert!(!catalog.to_json().to_string().contains(&excerpt));
        let orphan = from_pages(&chapters[1..2]);
        assert_eq!(orphan.nodes[0].title, "未命名章节 1");
        assert_eq!(orphan.nodes[0].title_source, "generated");
    }

    #[test]
    fn image_cover_front_group_preface_and_duplicate_printed_contents() {
        let mut chapters = pages(&[
            "",
            "关于本书",
            "声明",
            "书前说明",
            "献词",
            "目录",
            "Table of Contents",
            "目次",
            "序言",
            "前言",
            "第一章",
            "附录",
        ]);
        chapters[0].title_meta = json!({"pageRole": "cover"});
        assert!(chapters[0].lines.is_empty());
        let catalog = from_pages(&chapters);
        assert_tree(&catalog);
        assert_eq!(chapters.len(), 12);
        assert_eq!(catalog.chapter_count, 1);
        let nodes = &catalog.nodes;
        assert_eq!(nodes.len(), 10);
        assert_eq!(nodes[0].kind, "frontmatter");
        assert_eq!(nodes[0].title, "书前内容");
        assert!(nodes[0].default_collapsed);
        assert_eq!(nodes[1].title, "封面");
        assert_eq!(nodes[1].title_source, "page_role");
        for child in &nodes[1..=5] {
            assert_eq!(child.parent_id.as_ref(), Some(&nodes[0].id));
            assert!(!child.count_as_chapter);
        }
        assert!(
            nodes[6..8]
                .iter()
                .all(|n| n.kind == "preface" && n.depth == 0)
        );
        assert_eq!(nodes[8].target.as_ref().unwrap().chapter_index, 10);
        assert_eq!(nodes[9].kind, "appendix");
    }

    #[test]
    fn existing_front_group_and_unlinked_chapter_retained_once() {
        let xml = r#"<nav><ol>
          <li><a href="0.xhtml">书前内容</a><ol><li><a href="1.xhtml">献词</a></li></ol></li>
          <li><span>第一章</span><ol><li><a href="2.xhtml">（一）</a></li>
          <li><a href="3.xhtml">二</a></li></ol></li>
        </ol></nav>"#;
        let doc = roxmltree::Document::parse(xml).unwrap();
        let tree = chapter::toc_tree(&doc, "nav.xhtml", &|p| Some(p.to_owned()));
        let catalog = build_for_chapters(1, &pages(&[""; 4]), &tree, NavSource::Nav, |_, _| None);
        assert_tree(&catalog);
        assert_eq!(catalog.chapter_count, 1);
        let nodes = &catalog.nodes;
        assert_eq!(nodes.len(), 5);
        assert!(nodes[0].default_collapsed);
        assert_eq!(nodes[0].target.as_ref().unwrap().chapter_index, 0);
        assert_eq!(nodes[2].kind, "chapter");
        assert!(nodes[2].target.is_none());
        assert_eq!(nodes[0].end_target, nodes[3].target);
        assert_eq!(nodes[4].parent_id.as_ref(), Some(&nodes[2].id));
    }

    #[test]
    fn bad_parents_and_hidden_parent_cannot_break_the_output_tree() {
        let meta = Value::Null;
        let spine = [CatalogPage {
            chapter_key: "single",
            title_meta: &meta,
            role: None,
        }];
        let titles = ["第一章", "目录", "一", "二", "尾声", "封面", "献词"];
        let parents = [
            Some(2),
            Some(0),
            Some(1),
            Some(3),
            Some(99),
            Some(4),
            Some(4),
        ];
        let nav: Vec<_> = titles
            .iter()
            .enumerate()
            .map(|(i, &title)| NavEntry {
                title,
                parent_index: parents[i],
                source: NavSource::Nav,
                role: None,
                fragment: None,
                target: Some(ReaderTocTarget {
                    chapter_key: "single".to_owned(),
                    chapter_index: 0,
                    paragraph_index: Some(i as i64),
                    start_utf16: Some(0),
                }),
            })
            .collect();
        let catalog = build_catalog(1, &spine, &nav);
        assert_tree(&catalog);
        let nodes = &catalog.nodes;
        assert_eq!(nodes[1].parent_id.as_ref(), Some(&nodes[0].id));
        assert_eq!(nodes[3].depth, 0);
        assert_eq!(nodes[4].kind, "frontmatter");
        assert_eq!(nodes[4].parent_id.as_ref(), Some(&nodes[3].id));
        assert_eq!(nodes[6].parent_id.as_ref(), Some(&nodes[4].id));
        assert_eq!(catalog, build_catalog(1, &spine, &nav));
        assert!(build_catalog(0, &[], &[]).nodes.is_empty());
    }
}
