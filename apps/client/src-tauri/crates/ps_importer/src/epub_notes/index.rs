//! Back-of-book references. Page labels come from the publication, never the reader.
use super::*;

const MAX_RANGE: u32 = 128;
const MAX_REFS: usize = 128;

#[derive(Debug, PartialEq)]
pub(super) struct IndexEntry {
    pub paragraph: usize,
    pub term: String,
    pub label: String,
    pub start: usize,
    pub end: usize,
}

fn separator(c: char) -> bool {
    matches!(
        c,
        ',' | '，' | '、' | ';' | '；' | '·' | '.' | '…' | ':' | '：'
    ) || c.is_whitespace()
}

fn dash(c: char) -> bool {
    matches!(c, '-' | '–' | '—' | '〜' | '～' | '‐' | '‑' | '－' | '~')
}

fn decimal(s: &str) -> Option<u32> {
    if s.is_empty() || s.len() > 18 {
        return None;
    }
    s.chars().try_fold(0u32, |n, c| {
        let d = match c {
            '０'..='９' => c as u32 - '０' as u32,
            _ => c.to_digit(10)?,
        };
        (n < 100_000).then_some(n * 10 + d)
    })
}

pub(super) fn labels(raw: &str) -> Vec<String> {
    let raw = raw.trim();
    if let Some((first, last)) = raw.split_once(dash) {
        if let (Some(a), Some(b)) = (decimal(first.trim()), decimal(last.trim())) {
            if b >= a && b - a < MAX_RANGE {
                return (a..=b).map(|page| page.to_string()).collect();
            }
        }
        return Vec::new();
    }
    vec![normalize(raw)]
}

pub(super) fn is_page_reference(s: &str) -> bool {
    let s = s.trim();
    page_suffix(s) == Some(0) || labels(s).len() > 1
}

pub(super) fn normalize(label: &str) -> String {
    let label = label.trim();
    let label = label
        .strip_prefix("Page ")
        .or_else(|| label.strip_prefix("page "))
        .or_else(|| {
            label
                .strip_prefix('第')
                .and_then(|s| s.strip_suffix(['页', '頁']))
        })
        .unwrap_or(label)
        .trim();
    decimal(label).map_or_else(|| label.to_ascii_lowercase(), |n| n.to_string())
}

fn page_suffix(s: &str) -> Option<usize> {
    let start = s
        .trim_end_matches(|c: char| c.is_ascii_digit() || ('０'..='９').contains(&c))
        .len();
    if start < s.len() {
        decimal(&s[start..])?;
        return Some(start);
    }
    let start = s
        .trim_end_matches(|c: char| "ivxlcdmIVXLCDM".contains(c))
        .len();
    (start < s.len() && s.len() - start <= 12).then_some(start)
}

// Parse backwards so digits embedded in a term do not shift the page offsets.
fn parse_line(paragraph: usize, text: &str) -> Vec<IndexEntry> {
    let mut rest = text.trim_end();
    // A cross-reference without a page still owns its actual source span.
    static SEE_ALSO: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)^(.{1,120}?)[\s,，;；:：.。]+((?:see\s+also\s+|另[见見]|[参參][见見])\s*[:：]?\s*\S.{0,119})$").unwrap()
    });
    if let Some(parts) = SEE_ALSO.captures(rest) {
        let span = parts.get(2).unwrap();
        return vec![IndexEntry {
            paragraph,
            term: parts[1].trim().to_owned(),
            label: span.as_str().to_owned(),
            start: rest[..span.start()].encode_utf16().count(),
            end: rest.encode_utf16().count(),
        }];
    }
    let mut spans = Vec::new();
    while let Some(mut start) = page_suffix(rest) {
        let prefix = rest[..start].trim_end();
        if let Some(before) = prefix.strip_suffix(dash) {
            let left = before.trim_end();
            if let Some(i) = page_suffix(left) {
                start = i;
            }
        }
        let term = rest[..start].trim_end_matches(separator);
        if term.is_empty() || term.len() == start {
            break;
        }
        if spans.len() == MAX_REFS {
            return Vec::new();
        }
        spans.push(start..rest.len());
        rest = term;
    }
    let term = rest.trim();
    if term.is_empty() || term.chars().count() > 120 || term.contains(['。', '！', '？', '!', '?'])
    {
        return Vec::new();
    }
    let mut cursor = 0;
    let mut offset = 0;
    spans
        .into_iter()
        .rev()
        .map(|span| {
            let label = &text[span.clone()];
            offset += text[cursor..span.start].encode_utf16().count();
            let start = offset;
            offset += label.encode_utf16().count();
            cursor = span.end;
            IndexEntry {
                paragraph,
                term: term.to_owned(),
                label: label.to_owned(),
                start,
                end: offset,
            }
        })
        .collect()
}

pub(super) struct IndexChapterPlan {
    pub entries: Vec<IndexEntry>,
}

pub(super) fn parse_index_chapter(
    lines: &[String],
    title: &str,
    explicit: bool,
    backmatter: bool,
) -> Option<IndexChapterPlan> {
    if markers::notes_title(title) || lines.first().is_some_and(|s| markers::notes_title(s)) {
        return None;
    }
    let index_title = |s: &str| {
        matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "index"
                | "general index"
                | "subject index"
                | "name index"
                | "author index"
                | "索引"
                | "总索引"
                | "總索引"
                | "人名索引"
                | "主题索引"
                | "主題索引"
                | "事項索引"
                | "术语索引"
                | "術語索引"
        )
    };
    let titled = index_title(title) || lines.first().is_some_and(|s| index_title(s));
    if !explicit && !titled && !backmatter {
        return None;
    }
    let mut rows = 0;
    let mut matched = 0;
    let mut run = 0;
    let mut longest = 0;
    let mut entries = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        let s = line.trim();
        if s.is_empty() || index_title(s) || s.chars().count() == 1 {
            continue;
        }
        rows += 1;
        let refs = parse_line(i, line);
        if refs.is_empty() {
            run = 0;
            continue;
        }
        matched += 1;
        run += 1;
        longest = longest.max(run);
        entries.extend(refs.into_iter().take(MAX_REFERENCES - entries.len()));
    }
    // Untitled back matter needs stronger evidence than a named index.
    let evidence = if explicit || titled {
        longest >= 2 || rows == 1 && matched == 1
    } else {
        longest >= 5 && entries.len() > matched
    };
    (evidence && matched * 3 >= rows * 2).then_some(IndexChapterPlan { entries })
}

/// A printed page may restart in a later volume. Keep each distinct locator.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Page {
    pub doc: String,
    pub fragment: String,
    pub label: String,
    pub position: Position,
    pub excerpt: String,
}

#[derive(Default)]
pub(super) struct PrintedPages {
    by_label: HashMap<String, Vec<Page>>,
}

impl PrintedPages {
    pub fn record(&mut self, mut page: Page) {
        let key = normalize(&page.label);
        if key.is_empty() || key.len() > 64 {
            return;
        }
        let bucket = self.by_label.entry(key).or_default();
        if bucket.len() >= MAX_RANGE as usize || bucket.iter().any(|p| p.position == page.position)
        {
            return;
        }
        page.excerpt = page.excerpt.chars().take(320).collect();
        bucket.push(page);
    }

    pub fn lookup(&self, label: &str) -> Vec<&Page> {
        labels(label)
            .into_iter()
            .filter_map(|key| self.by_label.get(&key))
            .flatten()
            .take(MAX_RANGE as usize)
            .collect()
    }
}

pub(super) fn publisher_label(id: &str) -> Option<String> {
    let id = id.to_ascii_lowercase();
    let rest = ["pagebreak", "page", "pg", "p"]
        .iter()
        .find_map(|prefix| id.strip_prefix(*prefix))?
        .trim_start_matches(['-', '_', '.', ':']);
    decimal(rest)?;
    Some(rest.into())
}

pub(super) fn excerpt(line: &str, start_utf16: usize) -> String {
    if line.contains(HEIMU) {
        return HEIMU.into();
    }
    let mut offset = 0;
    line.chars()
        .skip_while(|c| {
            offset += c.len_utf16();
            offset <= start_utf16
        })
        .take(320)
        .collect::<String>()
        .trim()
        .to_owned()
}

pub(super) fn visible_text(node: Node) -> String {
    node.descendants()
        .filter(|n| n.is_text() && !n.ancestors().any(excluded))
        .filter_map(|n| n.text())
        .flat_map(str::chars)
        .take(512)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn page_break(node: Node) -> bool {
    tokens(node).any(|t| matches!(t, "doc-pagebreak" | "pagebreak" | "page-break"))
}

pub(super) fn printed_label(node: Node) -> Option<String> {
    if page_break(node) {
        for key in ["aria-label", "title", "data-page", "data-page-number"] {
            if let Some(label) = node.attribute(key).map(str::trim).filter(|s| !s.is_empty()) {
                return Some(label.chars().take(64).collect());
            }
        }
        let label = visible_text(node);
        if !label.is_empty() && label.len() <= 32 {
            return Some(label);
        }
    }
    let id = identifier(node)?;
    // "p12" is also a common paragraph ID. Require a publisher marker
    // or an empty anchor for that ambiguous shorthand.
    if !page_break(node)
        && id.starts_with(['p', 'P'])
        && id[1..].starts_with(|c: char| c.is_ascii_digit())
        && node.children().next().is_some()
    {
        return None;
    }
    publisher_label(id)
}

pub(super) type PageList<'z> = HashMap<&'z str, HashMap<String, Vec<String>>>;

pub(super) fn collect_list<'z>(
    body: Node,
    source: &'z str,
    entries: &archive::Entries<'z>,
    list: &mut PageList<'z>,
) {
    for n in body.descendants().filter(|n| n.is_element()) {
        let (label, href) = if n.has_tag_name("a")
            && n.ancestors().any(|a| {
                tokens(a).any(|t| matches!(t, "page-list" | "doc-pagelist" | "doc-page-list"))
            }) {
            (visible_text(n), n.attribute("href"))
        } else if n.has_tag_name("pageTarget") {
            let text = n
                .descendants()
                .find(|a| a.has_tag_name("navLabel"))
                .map(visible_text)
                .unwrap_or_default();
            (
                text,
                n.descendants()
                    .find(|a| a.has_tag_name("content"))
                    .and_then(|a| a.attribute("src")),
            )
        } else {
            continue;
        };
        if label.is_empty() || label.len() > 64 {
            continue;
        }
        if let Some((doc, fragment)) = href.and_then(|h| destination(source, h, entries)) {
            let labels = list.entry(doc).or_default().entry(fragment).or_default();
            if labels.len() < MAX_REFS && !labels.contains(&label) {
                labels.push(label);
            }
        }
    }
}

pub(super) fn map_pages(
    pages: &mut PrintedPages,
    list: Option<&HashMap<String, Vec<String>>>,
    path: &str,
    body: Node,
    chapter: usize,
    lines: &[String],
    positions: &BTreeMap<usize, (usize, usize)>,
) {
    for node in body.descendants().filter(|n| n.is_element()) {
        let fragment = identifier(node).unwrap_or_default();
        let listed = list.and_then(|l| {
            if node == body {
                l.get("").or_else(|| l.get(fragment))
            } else if !fragment.is_empty() {
                l.get(fragment)
            } else {
                None
            }
        });
        let printed = printed_label(node);
        if (listed.is_none() && printed.is_none()) || node.ancestors().any(excluded) {
            continue;
        }
        let Some(pos) = position(chapter, lines, positions, node) else {
            continue;
        };
        let Some(line) = lines.get(pos.1) else {
            continue;
        };
        let context = excerpt(line, pos.2);
        for label in listed.into_iter().flatten().chain(printed.iter()) {
            pages.record(Page {
                doc: path.to_owned(),
                fragment: fragment.to_owned(),
                label: label.to_owned(),
                position: pos,
                excerpt: context.clone(),
            });
        }
    }
}

fn mapped(source: &Resolved, page: &Page) -> Resolved {
    let mut result = source.clone();
    result.doc.clone_from(&page.doc);
    result.fragment.clone_from(&page.fragment);
    result.target = Some(page.position);
    let mut def = Definition::new(
        &page.excerpt,
        format!("{}:index", page.doc),
        page.label.clone(),
    );
    let preview = &mut Rc::make_mut(&mut def).preview;
    preview.printed = Some(page.label.clone());
    preview.text_anchor = true;
    result.definition = Some(def);
    result
}

fn complete(
    mut source: Resolved,
    term: Option<String>,
    linked: &[&Resolved],
    pages: &PrintedPages,
) -> Resolved {
    let see_also = term.is_some()
        && ["另见", "另見", "参见", "參見", "see "]
            .iter()
            .any(|prefix| source.label.to_ascii_lowercase().starts_with(*prefix));
    let mapped_pages = if see_also {
        Vec::new()
    } else {
        pages.lookup(&source.label)
    };
    let original = if source.kind == "index" {
        "index_reference"
    } else {
        "page_reference"
    };
    let mut result = if let Some(primary) = linked.first() {
        (*primary).clone()
    } else if let Some(page) = mapped_pages.first() {
        mapped(&source, page)
    } else {
        source.target = None;
        source.fragment.clear();
        source.definition = Some(Definition::new(
            if see_also {
                &source.label
            } else {
                "未找到可靠的印刷页码对应位置，无法预览。"
            },
            "index".into(),
            source.label.clone(),
        ));
        source.clone()
    };
    result.kind = source.kind;
    result.paragraph = source.paragraph;
    result.start = source.start;
    result.label.clone_from(&source.label);
    if let Some(def) = &mut result.definition {
        let def = Rc::make_mut(def);
        def.preview.original = Some(original);
        def.preview.term = term;
        def.preview.printed = (!see_also).then(|| source.label.clone());
        if linked.is_empty() {
            def.preview.unavailable = mapped_pages.is_empty();
        }
    }
    for other in linked.iter().skip(1) {
        result.add_candidate(other);
    }
    // A proven anchor wins over any label heuristic. For a range it usually
    // represents only the first page, so retain the remaining printed pages.
    let range = labels(&source.label);
    // A restarted numbering sequence (or a missing range start) has no
    // unique primary locator. Keep the proven candidates independently.
    let ambiguous = linked.is_empty()
        && !mapped_pages.is_empty()
        && mapped_pages
            .iter()
            .filter(|p| range.first() == Some(&normalize(&p.label)))
            .count()
            != 1;
    let primary_label = mapped_pages
        .iter()
        .find(|p| result.target == Some(p.position) && result.doc == p.doc)
        .map(|p| normalize(&p.label));
    if linked.is_empty() || range.len() > 1 {
        for page in mapped_pages {
            if result.target == Some(page.position) && result.doc == page.doc {
                continue;
            }
            if linked.iter().any(|l| {
                l.target == Some(page.position) && l.doc == page.doc
                    || normalize(&l.label) == normalize(&page.label)
            }) {
                continue;
            }
            result.add_candidate(&mapped(&source, page));
        }
    }
    if ambiguous {
        let first = result.candidate();
        if let Some(def) = result.definition.as_mut() {
            let def = Rc::make_mut(def);
            if def.preview.candidates.is_empty() {
                def.preview.candidates.push(first);
            }
            def.body.clear();
        }
        result.target = None;
        result.fragment.clear();
    }
    if range.len() > 1
        && let Some(label) = primary_label
        && let Some(def) = result.definition.as_mut()
        && let Some(first) = Rc::make_mut(def).preview.candidates.first_mut()
    {
        first["printedPageLabel"] = serde_json::json!(label);
    }
    result
}

pub(super) fn expand(
    plans: BTreeMap<usize, IndexChapterPlan>,
    chapters: &Chapters,
    pages: &PrintedPages,
    resolved: &mut Vec<Resolved>,
) {
    let paths: HashMap<_, _> = chapters.iter().map(|(&path, &(c, _))| (c, path)).collect();
    let mut rows = HashMap::<_, Vec<usize>>::new();
    for (i, link) in resolved.iter().enumerate() {
        if plans.contains_key(&link.chapter) && !link.point && link.kind == "index" {
            rows.entry((link.chapter, link.paragraph))
                .or_default()
                .push(i);
        }
    }
    let mut consumed = HashSet::new();
    let mut added = Vec::new();
    for (chapter, plan) in plans {
        let Some(&path) = paths.get(&chapter) else {
            continue;
        };
        for entry in plan.entries {
            let mut links = Vec::new();
            for &i in rows.get(&(chapter, entry.paragraph)).into_iter().flatten() {
                let link = &resolved[i];
                if link.start < entry.end
                    && link.start + link.label.encode_utf16().count() > entry.start
                {
                    links.push(link);
                    consumed.insert(i);
                }
            }
            let source = Resolved {
                chapter,
                paragraph: entry.paragraph,
                start: entry.start,
                label: entry.label,
                image: None,
                point: false,
                kind: "index",
                doc: path.into(),
                fragment: String::new(),
                target: None,
                definition: None,
            };
            added.push(complete(source, Some(entry.term), &links, pages));
        }
    }
    let mut i = 0;
    resolved.retain_mut(|link| {
        let keep = !consumed.contains(&i);
        i += 1;
        if keep
            && link.preview().is_some_and(|p| p.printed.is_some())
            && labels(&link.label).len() > 1
        {
            *link = complete(link.clone(), None, &[link], pages);
        }
        keep
    });
    resolved.extend(added);
}

// V5 stores one row per source locator. A range includes its printed end
// in that span. Intermediate published pages live in the link candidates.
pub(super) fn insert_entry(
    sink: &Sink,
    generation: i64,
    link: &str,
    term: &str,
    printed: Option<&str>,
) -> Result<()> {
    let range_end = printed.is_some_and(|s| labels(s).len() > 1);
    let count = sink
        .db
        .prepare_cached(
            "INSERT INTO epub_index_entries(
            book_id,generation,entry_id,chapter_index,term,printed_label,
            target_chapter_key,target_chapter,target_paragraph,target_offset_utf16,
            target_occurrence,source_start_utf16,source_end_utf16,is_range_end,context_excerpt)
         SELECT l.book_id,l.generation,l.link_id,l.chapter_index,?4,l.printed_page_label,
            l.target_chapter_key,l.target_chapter,l.target_paragraph,l.target_offset_utf16,
            l.target_occurrence,l.source_range_start,l.source_range_end,?5,
            CASE WHEN d.has_heimu THEN NULL
                 WHEN l.printed_page_label IS NULL THEN l.label
                 WHEN l.preview_kind != 'unavailable' THEN substr(d.body_text,1,320) END
         FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
         WHERE l.book_id=?1 AND l.generation=?2 AND l.link_id=?3",
        )?
        .execute(params![sink.id, generation, link, term, range_end])?;
    anyhow::ensure!(count == 1, "missing index link or definition");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_index_uses_page_list_and_preserves_ambiguity() {
        let mut pages = PrintedPages::default();
        for (chapter, label) in [(1, "102"), (1, "102"), (2, "102"), (3, "105")] {
            pages.record(Page {
                doc: format!("ch{chapter}.xhtml"),
                fragment: format!("page_{label}"),
                label: label.into(),
                position: (chapter, 2, 3),
                excerpt: excerpt("🧪 真实正文", 3),
            });
        }
        let entries = parse_line(0, "炼金术 102–105，217");
        let targets = pages.lookup(&entries[0].label);
        assert_eq!(targets.len(), 3);
        assert_eq!(targets[0].excerpt, "真实正文");
        assert_eq!(targets[2].position, (3, 2, 3));
        assert!(pages.lookup(&entries[1].label).is_empty());
        assert_eq!(publisher_label("page-0102").as_deref(), Some("0102"));
        assert_eq!(publisher_label("paragraph_12"), None);
    }

    #[test]
    fn no_published_pages_means_no_position() {
        let entry = parse_line(0, "炼金术 217").pop().unwrap();
        assert_eq!(entry.term, "炼金术");
        let pages = PrintedPages::default();
        assert!(pages.lookup(&entry.label).is_empty());
        let lines = ["炼金术 217".to_owned()];
        let plan = parse_index_chapter(&lines, "索引", false, true).unwrap();
        let mut results = Vec::new();
        expand(
            BTreeMap::from([(0, plan)]),
            &HashMap::from([("idx", (0, lines.as_slice()))]),
            &pages,
            &mut results,
        );
        let r = &results[0];
        assert_eq!(r.channel(), "annotation");
        assert_eq!(r.preview_kind(), "unavailable");
        assert_eq!(r.target, None);
        let value = r.candidate();
        assert_eq!(value["searchHint"], "炼金术");
        assert!(value.get("chapterIndex").is_none() && value.get("excerpt").is_none());
    }

    #[test]
    fn page_reference_ranges_preserve_source_units() {
        let entries = parse_line(3, "🧪炼金术 12，38，102–105，217");
        assert_eq!(entries.len(), 4);
        let range = &entries[2];
        assert_eq!((range.start, range.end), (12, 19));
        assert_eq!(range.term, "🧪炼金术");
        assert_eq!(labels(&range.label), ["102", "103", "104", "105"]);
        assert_eq!(labels("０１２"), ["12"]);
        assert!(labels("105–102").is_empty());
        assert!(labels("1–999999").is_empty());
    }

    #[test]
    fn ordinary_prose_is_not_an_index() {
        let prose = [
            "A long paragraph.",
            "A date 2020",
            "Discussion.",
            "See 12，18",
        ]
        .map(String::from);
        assert!(parse_index_chapter(&prose, "Index", false, true).is_none());
        let rows = ["铜 12，38", "铁 102–105", "锌 217"].map(String::from);
        assert!(parse_index_chapter(&rows, "Chapter", false, false).is_none());
        let plan = parse_index_chapter(&rows, "索引", false, true).unwrap();
        assert_eq!(plan.entries.len(), 4);
    }
}
