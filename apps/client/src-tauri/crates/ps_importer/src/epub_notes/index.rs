//! Back-of-book references. Page labels come from the publication, never the reader.
use super::*;

const MAX_RANGE: u32 = 128;
const MAX_REFS: usize = 128;
// Bound repeated term storage separately from the number of source anchors.
const MAX_TERM_BYTES: usize = 16 * 1024;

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
        ',' | '，' | '、' | ';' | '；' | '·' | '.' | '．' | '…' | ':' | '：'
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

const PAGE_PREFIXES: [&str; 4] = ["page ", "pages ", "pp.", "p."];

fn unwrapped(label: &str) -> &str {
    let label = label.trim();
    if let Some(inner) = label
        .strip_prefix('第')
        .and_then(|s| s.strip_suffix(['页', '頁']))
    {
        return inner.trim();
    }
    for prefix in PAGE_PREFIXES {
        if let Some(head) = label.get(..prefix.len())
            && head.eq_ignore_ascii_case(prefix)
        {
            return label[prefix.len()..].trim();
        }
    }
    label
}

pub(super) fn labels(raw: &str) -> Vec<String> {
    let raw = unwrapped(raw);
    if let Some((first, last)) = raw.split_once(dash) {
        if let (Some(a), Some(b)) = (decimal(first.trim()), decimal(last.trim()))
            && b >= a
            && b - a < MAX_RANGE
        {
            return (a..=b).map(|page| page.to_string()).collect();
        }
        return Vec::new();
    }
    vec![normalize(raw)]
}

pub(super) fn is_page_reference(s: &str) -> bool {
    let s = s.trim();
    let raw = unwrapped(s);
    // A bare year or date interval is weak evidence even in backmatter.
    // The publisher can still disambiguate it with an explicit page prefix.
    if raw == s
        && raw
            .split(dash)
            .any(|part| matches!(decimal(part.trim()), Some(1000..=2099)))
    {
        return false;
    }
    bare_suffix(raw) == Some(0) || raw.contains(dash) && !labels(raw).is_empty()
}

pub(super) fn normalize(label: &str) -> String {
    let label = unwrapped(label);
    decimal(label).map_or_else(|| label.to_ascii_lowercase(), |n| n.to_string())
}

fn bare_suffix(s: &str) -> Option<usize> {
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
    static ROMAN: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)^m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$").unwrap()
    });
    (start < s.len() && s.len() - start <= 15 && ROMAN.is_match(&s[start..])).then_some(start)
}

// Keep the publisher's entire label in the source span, including wrappers.
// All offsets here are byte boundaries until parse_line emits UTF-16 ranges.
fn page_suffix(s: &str) -> Option<usize> {
    let chinese = s.strip_suffix(['页', '頁']);
    let end = chinese.unwrap_or(s).trim_end();
    let mut start = bare_suffix(end)?;
    if let Some(before) = end[..start].trim_end().strip_suffix(dash) {
        let left = before.trim_end();
        if let Some(i) = bare_suffix(left)
            && (i == 0 || left[..i].ends_with(separator) || left[..i].ends_with('第'))
        {
            start = i;
        }
    }
    let before = end[..start].trim_end();
    if chinese.is_some() {
        start = before.strip_suffix('第')?.len();
    } else {
        for prefix in PAGE_PREFIXES {
            let prefix = prefix.trim_end();
            if let Some(i) = before.len().checked_sub(prefix.len())
                && before
                    .get(i..)
                    .is_some_and(|p| p.eq_ignore_ascii_case(prefix))
                && (i == 0 || before[..i].ends_with(separator))
            {
                start = i;
                break;
            }
        }
    }
    is_page_reference(&s[start..]).then_some(start)
}

fn chapter_heading(term: &str) -> bool {
    static HEADING: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(concat!(
            r"(?i)^(?:第[〇零一二三四五六七八九十百千两兩0-9０-９]+[卷篇章节節部]",
            r"|(?:chapter|part|section|volume|pages?|(?:foot|end)?notes?)(?:\s|$)",
            r"|[脚腳尾]?[注註]\s*[0-9０-９]+|[\[【〔(（][0-9０-９]+[\]】〕)）]",
            r"|[0-9０-９]+[.．、)）]\s+)",
        ))
        .unwrap()
    });
    HEADING.is_match(term)
}

// Work on slices of the original paragraph. In particular, a trailing "see
// also" is a separate source anchor, not part of the preceding term or page.
fn parse_line(paragraph: usize, text: &str) -> Vec<IndexEntry> {
    static SEE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?i)(?:^|[\s,，;；:：.。])((?:see(?:\s+also)?\s+|另[见見]|[参參][见見])\s*[:：]?\s*\S)").unwrap()
    });
    let text = text.trim_end();
    let mut rest = text;
    let mut spans = Vec::new();
    if let Some(parts) = SEE.captures(text) {
        let start = parts.get(1).unwrap().start();
        spans.push(start..text.len());
        rest = text[..start]
            .trim_end_matches(separator)
            .trim_end_matches('。');
    }
    rest = rest.trim_end_matches(separator);
    while let Some(start) = page_suffix(rest) {
        let before = &rest[..start];
        let term = before.trim_end_matches(separator);
        if (!before.is_empty() && term.len() == start)
            || (before.ends_with(['.', '．'])
                && term.ends_with(|c: char| matches!(c, '0'..='9' | '０'..='９')))
        {
            break;
        }
        if spans.len() == MAX_REFS {
            return Vec::new();
        }
        spans.push(start..rest.len());
        rest = term;
    }
    // An empty term is only usable after an explicit continuation on the
    // previous line. Chapter classification checks that before emitting it.
    let term = rest.trim();
    if spans.is_empty()
        || term.len() > MAX_TERM_BYTES
        || chapter_heading(term)
        || term.contains(['。', '！', '？', '!', '?'])
        || !term.is_empty() && !term.chars().any(char::is_alphabetic)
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

fn index_heading(s: &str) -> bool {
    let s = s.trim();
    s.len() <= 64
        && (is_index_document_heading(s) || matches!(s, "事项索引" | "词条索引" | "詞條索引"))
}

fn other_heading(s: &str) -> bool {
    let s = s.trim();
    if s.len() > 64 {
        return false;
    }
    is_toc_heading(s)
        || markers::notes_title(s)
        || matches!(
            s.to_ascii_lowercase().as_str(),
            "参考文献"
                | "參考文獻"
                | "参考书目"
                | "參考書目"
                | "bibliography"
                | "references"
                | "works cited"
                | "page list"
                | "page-list"
                | "页码"
                | "頁碼"
        )
}

pub(super) fn parse_index_chapter(
    lines: &[String],
    title: &str,
    explicit: bool,
    backmatter: bool,
) -> Option<IndexChapterPlan> {
    let opening = lines.iter().find(|s| !s.trim().is_empty());
    let opens_index = opening.is_some_and(|s| index_heading(s));
    let named = explicit || index_heading(title) || opens_index;
    // The resolver uses the presence of a plan to route the *whole* chapter.
    // Leave mixed documents to expand(), after TOC and note links are known.
    if !named && !backmatter
        || other_heading(title)
        || lines
            .iter()
            .any(|s| other_heading(s) || !opens_index && index_heading(s))
    {
        return None;
    }
    section_plan(lines, Some(named), |_| false)
}

fn section_plan(
    lines: &[String],
    unheaded: Option<bool>,
    navigation: impl Fn(usize) -> bool,
) -> Option<IndexChapterPlan> {
    let first = lines
        .iter()
        .enumerate()
        .position(|(i, line)| index_heading(line) && !navigation(i));
    if first.is_none() && unheaded.is_none() {
        return None;
    }
    let named = first.is_some() || unheaded == Some(true);
    // A nav document may contain several lists. Never carry evidence, a
    // wrapped term, or a continuation across a section boundary.
    let mut entries = Vec::new();
    let mut start = first.map_or(0, |i| i + 1);
    let mut active = true;
    for (i, line) in lines.iter().enumerate().skip(start) {
        let index = index_heading(line);
        if !index && !other_heading(line) {
            continue;
        }
        if active {
            parse_section(&lines[start..i], start, named, &mut entries);
        }
        active = index && !navigation(i);
        start = i + 1;
    }
    if active {
        parse_section(&lines[start..], start, named, &mut entries);
    }
    (!entries.is_empty()).then_some(IndexChapterPlan { entries })
}

fn parse_section(lines: &[String], base: usize, named: bool, entries: &mut Vec<IndexEntry>) {
    let initial = entries.len();
    let mut rows = 0;
    let mut matched = 0;
    let mut strong = 0;
    let mut run = 0;
    let mut longest = 0;
    let mut prefix = String::new();
    let mut continuation = None;
    for (i, line) in lines.iter().enumerate() {
        if entries.len() == MAX_REFERENCES {
            break;
        }
        let s = line.trim();
        if s.is_empty() {
            prefix.clear();
            continuation = None;
            continue;
        }
        let wraps = named && (s.ends_with([',', '，', '、', ';', '；']) || s.ends_with(dash));
        // One anchor cannot span two paragraphs. Keep both printed endpoints
        // at their own offsets when the publisher breaks a range at the dash.
        let row = if named
            && s.ends_with(dash)
            && lines.get(i + 1).is_some_and(|next| {
                next.trim_start()
                    .starts_with(|c: char| matches!(c, '0'..='9' | '０'..='９'))
            }) {
            line.trim_end().trim_end_matches(dash)
        } else {
            line
        };
        let mut refs = parse_line(base + i, row);
        if refs.is_empty() && wraps && prefix.len() + s.len() <= MAX_TERM_BYTES {
            prefix.push_str(s);
            continuation = None;
            continue;
        }
        if refs.is_empty() && s.chars().count() == 1 && prefix.is_empty() {
            continuation = None;
            continue;
        }
        rows += 1;
        let previous = continuation.take();
        let Some(first) = refs.first() else {
            prefix.clear();
            run = 0;
            continue;
        };
        prefix.push_str(&first.term);
        let mut term = if prefix.is_empty() {
            let Some(term) = previous else {
                run = 0;
                continue;
            };
            term
        } else {
            std::mem::take(&mut prefix)
        };
        if term.len() > MAX_TERM_BYTES || chapter_heading(&term) {
            run = 0;
            continue;
        }
        // The reader nests rows by their printed em-dash depth. Preserve
        // repeated siblings and normalize other unambiguous subentry marks.
        if let Some(child) = term.strip_prefix('–').or_else(|| term.strip_prefix("- ")) {
            term = format!("—{child}");
        }
        if refs.len() > 1 || labels(&first.label).len() > 1 {
            strong += 1;
        }
        for entry in &mut refs {
            entry.term.clone_from(&term);
        }
        continuation = wraps.then_some(term);
        matched += 1;
        run += 1;
        longest = longest.max(run);
        entries.extend(refs.into_iter().take(MAX_REFERENCES - entries.len()));
    }
    // A backmatter flag can cover prose and numeric tables. Require repeated
    // locator lists or ranges, rather than accepting a single numeric outlier.
    let evidence = if named {
        longest >= 2 || rows == 1 && matched == 1
    } else {
        longest >= 5 && strong >= 2
    };
    if !evidence || matched * 3 < rows * 2 {
        entries.truncate(initial);
    }
}

/// A printed page may restart in a later volume. Keep each distinct locator.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Page<'a> {
    pub doc: String,
    pub fragment: String,
    pub label: String,
    pub position: Position,
    pub text: &'a str,
}

impl Page<'_> {
    fn matches(&self, link: &Resolved) -> bool {
        link.doc == self.doc && link.fragment == self.fragment && link.target == Some(self.position)
    }
}

#[derive(Default)]
pub(super) struct PrintedPages<'a> {
    by_label: HashMap<String, Vec<Page<'a>>>,
}

impl<'a> PrintedPages<'a> {
    pub fn record(&mut self, page: Page<'a>) {
        let key = normalize(&page.label);
        if key.is_empty() || key.len() > 64 {
            return;
        }
        let bucket = self.by_label.entry(key).or_default();
        if bucket.len() >= MAX_RANGE as usize
            || bucket.iter().any(|p| {
                p.doc == page.doc && p.fragment == page.fragment && p.position == page.position
            })
        {
            return;
        }
        bucket.push(page);
    }

    pub fn lookup(&self, label: &str) -> Vec<&Page<'a>> {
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
    let suffix = ["pagebreak", "page", "pg", "p"]
        .iter()
        .find_map(|prefix| id.strip_prefix(*prefix))?;
    let rest = suffix.trim_start_matches(['-', '_', '.', ':']);
    // Roman numerals need a delimiter, otherwise ordinary IDs like "pix" match.
    if decimal(rest).is_none() && (suffix == rest || bare_suffix(rest) != Some(0)) {
        return None;
    }
    Some(rest.into())
}

// Page maps borrow the source. Only materialize a definition when referenced.
fn page_text(line: &str, start_utf16: usize) -> &str {
    if line.contains(HEIMU) {
        return HEIMU;
    }
    let mut offset = 0;
    for (byte, ch) in line.char_indices() {
        if offset == start_utf16 {
            return line[byte..].trim();
        }
        offset += ch.len_utf16();
        if offset > start_utf16 {
            break;
        }
    }
    ""
}

pub(super) fn excerpt(line: &str, start_utf16: usize) -> String {
    // One extra character lets Definition::new report its own safety limit.
    page_text(line, start_utf16)
        .chars()
        .take(MAX_BODY + 1)
        .collect()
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
        && bare_suffix(id[1..].trim_start_matches(['-', '_', '.', ':'])) == Some(0)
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
    collect_list_with(body, |href| destination(source, href, entries), list);
}

fn collect_list_with<'z>(
    body: Node,
    resolve: impl Fn(&str) -> Option<(&'z str, String)>,
    list: &mut PageList<'z>,
) {
    for n in body.descendants().filter(|n| n.is_element()) {
        let (label, href) = if n.has_tag_name("a")
            && n.ancestors().any(|a| {
                tokens(a).any(|t| matches!(t, "page-list" | "doc-pagelist" | "doc-page-list"))
            }) {
            let mut label = visible_text(n);
            if label.is_empty() {
                label = n
                    .attribute("aria-label")
                    .or_else(|| n.attribute("title"))
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
            }
            (label, n.attribute("href"))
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
        if label.is_empty() || label.len() > 64 || n.ancestors().any(excluded) {
            continue;
        }
        if let Some((doc, fragment)) = href.and_then(&resolve) {
            let labels = list.entry(doc).or_default().entry(fragment).or_default();
            if labels.len() < MAX_REFS && !labels.contains(&label) {
                labels.push(label);
            }
        }
    }
}

pub(super) fn map_pages<'a>(
    pages: &mut PrintedPages<'a>,
    list: Option<&HashMap<String, Vec<String>>>,
    path: &str,
    body: Node,
    chapter: usize,
    lines: &'a [String],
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
        let text = page_text(line, pos.2);
        for label in listed.into_iter().flatten().chain(printed.iter()) {
            pages.record(Page {
                doc: path.to_owned(),
                fragment: fragment.to_owned(),
                label: label.to_owned(),
                position: pos,
                text,
            });
        }
    }
}

fn mapped(source: &Resolved, page: &Page) -> Resolved {
    let mut result = source.clone();
    result.doc.clone_from(&page.doc);
    result.fragment.clone_from(&page.fragment);
    result.target = Some(page.position);
    let mut def = Definition::new(page.text, format!("{}:index", page.doc), page.label.clone());
    let preview = &mut Rc::make_mut(&mut def).preview;
    preview.printed = Some(page.label.clone());
    preview.text_anchor = true;
    result.definition = Some(def);
    result
}

fn unavailable(mut source: Resolved) -> Resolved {
    source.target = None;
    source.fragment.clear();
    source.definition = Some(Definition::new("", "index".into(), source.label.clone()));
    source
}

// A resolved definition belongs to this href, even when its publisher used
// different text in the page list. An ambiguous or missing definition can
// only be recovered by its complete physical locator, never by term or label.
fn bound_page(source: &Resolved, link: &Resolved, pages: &[&Page]) -> Resolved {
    if link
        .preview()
        .is_some_and(|p| !p.unavailable && p.candidates.is_empty())
    {
        return link.clone();
    }
    if let Some(page) = pages.iter().find(|page| page.matches(link)) {
        return mapped(source, page);
    }
    // Duplicate IDs can point to a text and an image on the same page.
    // Keep their alternatives (including redaction flags) without claiming
    // a primary destination or applying unrelated candidates to this page.
    if !link.fragment.is_empty()
        && let Some(preview) = link.preview()
        && !preview.candidates.is_empty()
        && preview
            .candidates
            .iter()
            .all(|item| item["documentKey"] == link.doc && item["fragment"] == link.fragment)
    {
        let mut result = link.clone();
        result.target = None;
        if let Some(def) = &mut result.definition {
            Rc::make_mut(def).body.clear();
        }
        return result;
    }
    unavailable(source.clone())
}

fn complete(
    source: Resolved,
    term: Option<String>,
    linked: &[&Resolved],
    pages: &PrintedPages,
) -> Resolved {
    let see_also = term.is_some() && !is_page_reference(&source.label);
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
    let range = labels(&source.label);
    let single = !see_also && range.len() == 1;
    let mut result = if let Some(primary) = linked.first() {
        if single && linked.len() > 1 {
            // Conflicting hrefs over one source span do not establish a primary.
            unavailable(source.clone())
        } else if single {
            bound_page(&source, primary, &mapped_pages)
        } else {
            (*primary).clone()
        }
    } else if let Some(page) = mapped_pages.first() {
        mapped(&source, page)
    } else {
        unavailable(source.clone())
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
    }
    if !single {
        for other in linked.iter().skip(1) {
            result.add_candidate(other);
        }
    }
    // A proven anchor wins over any label heuristic. For a range it usually
    // represents only the first page, so retain the remaining printed pages.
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
        .find(|p| p.matches(&result))
        .map(|p| normalize(&p.label));
    if linked.is_empty() || range.len() > 1 {
        for page in mapped_pages {
            if page.matches(&result) {
                continue;
            }
            if linked
                .iter()
                .any(|l| page.matches(l) || normalize(&l.label) == normalize(&page.label))
            {
                continue;
            }
            result.add_candidate(&mapped(&source, page));
        }
    }
    if ambiguous {
        let first = result
            .preview()
            .filter(|p| p.candidates.is_empty())
            .map(|_| result.candidate());
        if let Some(def) = result.definition.as_mut() {
            let def = Rc::make_mut(def);
            if let Some(first) = first {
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

fn covers_locator(entry: &IndexEntry, link: &Resolved) -> bool {
    let label = link.label.trim();
    let start = link.start
        + link.label[..link.label.len() - link.label.trim_start().len()]
            .encode_utf16()
            .count();
    if label.is_empty() || start < entry.start || start + label.encode_utf16().count() > entry.end {
        return false;
    }
    // A link may cover just the digits inside "第12页", either endpoint of
    // a range, or the term after "see also". Never bind a partial digit.
    if !is_page_reference(&entry.label) {
        return true;
    }
    let raw = unwrapped(&entry.label);
    (label == entry.label
        || raw == label
        || raw
            .split_once(dash)
            .is_some_and(|(a, b)| label == a.trim() || label == b.trim()))
        && entry
            .label
            .match_indices(label)
            .any(|(i, _)| entry.start + entry.label[..i].encode_utf16().count() == start)
}

fn add_local_plans(
    plans: &mut BTreeMap<usize, IndexChapterPlan>,
    chapters: &Chapters,
    resolved: &[Resolved],
) {
    // A document classified as TOC bypasses the initial chapter scan.
    // A TOC link named "Index" is a destination, not a section heading.
    let mut navigation = HashMap::<_, HashSet<_>>::new();
    let mut anchors = HashMap::<_, BTreeMap<_, Vec<_>>>::new();
    for link in resolved {
        if link.channel() == "navigation" {
            navigation
                .entry(link.chapter)
                .or_default()
                .insert(link.paragraph);
        } else if !link.point
            && link.kind == "index"
            && !plans.contains_key(&link.chapter)
            && is_page_reference(&link.label)
        {
            anchors
                .entry(link.chapter)
                .or_default()
                .entry(link.paragraph)
                .or_default()
                .push(link);
        }
    }
    for &(chapter, lines) in chapters.values() {
        let nav = navigation.get(&chapter);
        let linked_heading = nav.is_some_and(|rows| {
            rows.iter()
                .any(|&i| lines.get(i).is_some_and(|s| index_heading(s)))
        });
        if linked_heading {
            plans.remove(&chapter);
        }
        let std::collections::btree_map::Entry::Vacant(slot) = plans.entry(chapter) else {
            continue;
        };
        if let Some(plan) = section_plan(lines, None, |i| nav.is_some_and(|n| n.contains(&i))) {
            slot.insert(plan);
            continue;
        }
        // Some publishers mark only the individual index-locator anchors.
        // A confirmed row supplies its other page labels, never adjacent rows.
        let mut entries = Vec::new();
        for (i, links) in anchors.remove(&chapter).unwrap_or_default() {
            if entries.len() == MAX_REFERENCES {
                break;
            }
            let Some(line) = lines.get(i) else { continue };
            let row = parse_line(i, line);
            if row
                .iter()
                .any(|e| !e.term.is_empty() && links.iter().any(|l| covers_locator(e, l)))
            {
                entries.extend(row.into_iter().take(MAX_REFERENCES - entries.len()));
            }
        }
        if !entries.is_empty() {
            slot.insert(IndexChapterPlan { entries });
        }
    }
}

pub(super) fn expand(
    mut plans: BTreeMap<usize, IndexChapterPlan>,
    chapters: &Chapters,
    pages: &PrintedPages,
    resolved: &mut Vec<Resolved>,
) {
    add_local_plans(&mut plans, chapters, resolved);
    let paths: HashMap<_, _> = chapters.iter().map(|(&path, &(c, _))| (c, path)).collect();
    let mut rows = HashMap::<_, Vec<usize>>::new();
    for (i, link) in resolved.iter().enumerate() {
        if plans.contains_key(&link.chapter) && !link.point {
            rows.entry((link.chapter, link.paragraph))
                .or_default()
                .push(i);
        }
    }
    let mut consumed = HashSet::new();
    let mut added = Vec::new();
    let no_pages = PrintedPages::default();
    for (chapter, plan) in plans {
        let Some(&path) = paths.get(&chapter) else {
            continue;
        };
        'entries: for entry in plan.entries {
            let mut links = Vec::new();
            let mut overlaps = Vec::new();
            for &i in rows.get(&(chapter, entry.paragraph)).into_iter().flatten() {
                let link = &resolved[i];
                if link.channel() == "navigation" && !is_page_reference(&link.label) {
                    // The TOC may link just the title and print its number outside the href.
                    continue 'entries;
                }
                if link.start < entry.end
                    && link.start + link.label.encode_utf16().count() > entry.start
                {
                    // A real chapter button, TOC or note keeps its source span.
                    // A single broad href cannot prove every number in a list.
                    let exact = covers_locator(&entry, link);
                    let page_link = link.kind == "cross_reference"
                        && (link.preview().is_some_and(|p| p.printed.is_some())
                            || exact && is_page_reference(&link.label));
                    if link.kind != "index" && !page_link {
                        continue 'entries;
                    }
                    overlaps.push(i);
                    if exact && !consumed.contains(&i) {
                        links.push(link);
                    }
                }
            }
            // A conflicting source span is not plain text. Do not retry it as
            // a label-only lookup across all volumes.
            let lookup = if !overlaps.is_empty() && links.is_empty() {
                &no_pages
            } else {
                pages
            };
            consumed.extend(overlaps);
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
            added.push(complete(source, Some(entry.term), &links, lookup));
        }
    }
    let mut i = 0;
    resolved.retain_mut(|link| {
        let keep = !consumed.contains(&i);
        i += 1;
        if keep
            && link.kind == "index"
            && !is_page_reference(&link.label)
            && let Some(def) = &mut link.definition
        {
            // An index term can be a real href without being a printed page.
            Rc::make_mut(def).preview.printed = None;
        } else if keep
            && link.preview().is_some_and(|p| {
                p.printed.is_some()
                    && (labels(&link.label).len() > 1
                        || !p.candidates.is_empty() && is_page_reference(&link.label))
            })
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
                 WHEN l.printed_page_label IS NULL THEN
                   CASE WHEN lower(l.label) LIKE 'see %' AND lower(l.label) NOT LIKE 'see also %'
                        THEN 'see also ' || substr(l.label,5) ELSE l.label END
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
    fn epub_page_list_maps_wrapped_labels_to_exact_utf16_anchors() {
        let nav = roxmltree::Document::parse(
            r#"<body xmlns:epub="http://www.idpf.org/2007/ops">
                <nav epub:type="toc"><a href="body.xhtml#wrong">12</a></nav>
                <nav epub:type="page-list"><ol>
                    <li><a href="body.xhtml#front">xiv</a></li>
                    <li><a href="body.xhtml#a">12</a></li>
                    <li><a href="body.xhtml#b" aria-label="第13页"/></li>
                </ol></nav>
            </body>"#,
        )
        .unwrap();
        let mut list = PageList::new();
        collect_list_with(
            nav.root_element(),
            |href| Some(("body.xhtml", href.strip_prefix("body.xhtml#")?.to_owned())),
            &mut list,
        );
        let items = &list["body.xhtml"];
        assert_eq!(items.len(), 3);
        assert!(!items.contains_key("wrong"));

        let body = roxmltree::Document::parse(
            "<body><p>𠮷<span id='front'/>甲<span id='a'/>乙<span id='b'/>丙</p></body>",
        )
        .unwrap();
        let positions = body
            .descendants()
            .filter(|n| n.has_tag_name("span"))
            .enumerate()
            .map(|(i, n)| (n.range().start, (0, 2 + i)))
            .collect();
        let text = ["𠮷甲乙丙".to_owned()];
        let mut pages = PrintedPages::default();
        map_pages(
            &mut pages,
            Some(items),
            "body.xhtml",
            body.root_element(),
            1,
            &text,
            &positions,
        );
        let lines = ["𠮷词 XIV，p.12，第13页，99".to_owned()];
        let plan = parse_index_chapter(&lines, "人名索引", false, true).unwrap();
        let mut links = Vec::new();
        expand(
            BTreeMap::from([(0, plan)]),
            &HashMap::from([
                ("idx", (0, lines.as_slice())),
                ("body.xhtml", (1, text.as_slice())),
            ]),
            &pages,
            &mut links,
        );
        assert_eq!(links.len(), 4);
        for (i, (label, fragment, excerpt)) in [
            ("XIV", "front", "甲乙丙"),
            ("p.12", "a", "乙丙"),
            ("第13页", "b", "丙"),
        ]
        .into_iter()
        .enumerate()
        {
            let link = &links[i];
            assert_eq!(link.label, label);
            assert_eq!(link.fragment, fragment);
            assert_eq!(link.target, Some((1, 0, i + 2)));
            assert_eq!(link.preview().unwrap().term.as_deref(), Some("𠮷词"));
            assert_eq!(link.candidate()["body"], excerpt);
            assert!(link.preview().unwrap().candidates.is_empty());
        }
        assert_eq!(links[3].preview_kind(), "unavailable");
        assert!(links[3].target.is_none());
    }

    #[test]
    fn years_note_markers_and_decimal_prose_do_not_supply_locators() {
        for label in [
            "2024",
            "１９９９",
            "1998–2001",
            "1998年",
            "12.5",
            "１２．５",
            "IIII",
            "p.IIX",
        ] {
            assert!(!is_page_reference(label), "{label}");
            assert!(parse_line(0, &format!("甲 {label}")).is_empty(), "{label}");
        }
        for label in [
            "IV",
            "xii",
            "p.12",
            "第12页",
            "12-15",
            "第１２–１５頁",
            "12",
            "p.2024",
        ] {
            assert!(is_page_reference(label), "{label}");
            let line = format!("𠮷甲 {label}");
            let entries = parse_line(0, &line);
            assert_eq!(entries.len(), 1, "{label}");
            assert_eq!(entries[0].label, label);
            assert_eq!(entries[0].term, "𠮷甲");
            assert_eq!(
                (entries[0].start, entries[0].end),
                (4, line.encode_utf16().count())
            );
        }
        assert_eq!(publisher_label("page-xii").as_deref(), Some("xii"));
        assert!(publisher_label("pix").is_none());
        let notes = ["[1] 参照文献 12，13", "注2 来源 17，22"].map(String::from);
        for title in ["脚注", "Notes", "Index"] {
            assert!(parse_index_chapter(&notes, title, true, true).is_none());
        }
    }

    fn test_link(kind: &'static str, paragraph: usize, start: usize, label: &str) -> Resolved {
        Resolved {
            chapter: 0,
            paragraph,
            start,
            label: label.into(),
            image: None,
            point: false,
            kind,
            doc: "body".into(),
            fragment: "dest".into(),
            target: Some((1, 2, 3)),
            definition: matches!(kind, "index" | "footnote" | "cross_reference")
                .then(|| Definition::new("链接正文", kind.into(), label.into())),
        }
    }

    #[test]
    fn one_href_binds_only_its_definition_or_complete_locator() {
        let mut pages = PrintedPages::default();
        for (fragment, text) in [("dest", "甲"), ("alias", "乙")] {
            pages.record(Page {
                doc: "body".into(),
                fragment: fragment.into(),
                label: "12".into(),
                position: (1, 2, 3),
                text,
            });
        }
        assert_eq!(pages.lookup("12").len(), 2);
        let lines = ["词条 第12页，12，13".to_owned()];
        let chapters = HashMap::from([("idx", (0, lines.as_slice()))]);
        let resolve = |link| {
            let plan = parse_index_chapter(&lines, "主题索引", false, true).unwrap();
            let mut links = vec![link];
            expand(BTreeMap::from([(0, plan)]), &chapters, &pages, &mut links);
            assert_eq!(links.len(), 3);
            assert_eq!(links[0].label, "第12页");
            assert_eq!(links[0].start, 3);
            assert!(links[0].preview().unwrap().candidates.is_empty());
            assert_eq!(links[1].preview().unwrap().candidates.len(), 2);
            assert_eq!(links[2].preview_kind(), "unavailable");
            links.remove(0)
        };
        let mut link = test_link("index", 0, 4, "12");
        assert_eq!(resolve(link.clone()).candidate()["body"], "链接正文");
        let shifted = test_link("index", 0, 3, "12");
        assert_eq!(resolve(shifted).preview_kind(), "unavailable");
        let mut ambiguous = link.clone();
        let mut other = test_link("index", 0, 9, "13");
        other.fragment = "other".into();
        other.target = Some((1, 3, 0));
        ambiguous.add_candidate(&other);
        assert!(!ambiguous.preview().unwrap().candidates.is_empty());
        assert_eq!(resolve(ambiguous.clone()).candidate()["body"], "甲");
        ambiguous.fragment = "missing".into();
        assert_eq!(resolve(ambiguous).preview_kind(), "unavailable");
        link.definition = None;
        let exact = resolve(link.clone()).candidate();
        assert_eq!(exact["chapterKey"], "body");
        assert_eq!(exact["fragment"], "dest");
        assert_eq!(exact["paragraphIndex"], 2);
        assert_eq!(exact["startUtf16"], 3);
        assert_eq!(exact["body"], "甲");
        for (doc, fragment, target) in [
            ("elsewhere", "dest", (1, 2, 3)),
            ("body", "missing", (1, 2, 3)),
            ("body", "dest", (1, 4, 3)),
            ("body", "dest", (1, 2, 4)),
        ] {
            let mut stale = link.clone();
            stale.doc = doc.into();
            stale.fragment = fragment.into();
            stale.target = Some(target);
            let result = resolve(stale);
            assert_eq!(result.preview_kind(), "unavailable");
            assert_eq!(result.target, None);
            assert_eq!(result.candidate()["searchHint"], "词条");
            assert!(result.candidate().get("body").is_none());
        }
    }

    #[test]
    fn a_broad_href_does_not_prove_any_individual_page() {
        let lines = ["词条 12，13".to_owned()];
        for label in ["12，13", "1"] {
            let plan = parse_index_chapter(&lines, "索引", false, false).unwrap();
            let mut links = vec![test_link("index", 0, 3, label)];
            expand(
                BTreeMap::from([(0, plan)]),
                &HashMap::from([("idx", (0, lines.as_slice()))]),
                &PrintedPages::default(),
                &mut links,
            );
            assert_eq!(links.len(), 2);
            for link in links {
                assert!(link.target.is_none());
                assert_eq!(link.preview_kind(), "unavailable");
                assert!(link.preview().unwrap().candidates.is_empty());
            }
        }
    }

    #[test]
    fn mixed_navigation_index_and_notes_keep_separate_regions() {
        let lines = [
            "目录",
            "人名索引",
            "序言 5",
            "主题索引",
            "词条 12，13",
            "脚注",
            "来源 22，23",
            "目录",
            "附录 31",
        ]
        .map(String::from);
        let mut links = vec![
            test_link("toc", 1, 0, "人名索引"),
            test_link("chapter_nav", 2, 0, "序言"),
            test_link("cross_reference", 4, 3, "12"),
            test_link("footnote", 6, 3, "22"),
            test_link("toc", 8, 0, "附录"),
        ];
        assert!(parse_index_chapter(&lines, "目录", true, true).is_none());
        assert!(parse_index_chapter(&lines, "主题索引", true, true).is_none());
        expand(
            BTreeMap::new(),
            &HashMap::from([("mixed", (0, lines.as_slice()))]),
            &PrintedPages::default(),
            &mut links,
        );
        assert_eq!(links.len(), 6);
        assert_eq!(
            links.iter().filter(|l| l.channel() == "navigation").count(),
            3
        );
        assert_eq!(links[1].kind, "chapter_nav");
        assert_eq!(links[2].kind, "footnote");
        let index: Vec<_> = links.iter().filter(|r| r.kind == "index").collect();
        assert_eq!(index.len(), 2);
        assert!(index.iter().all(|r| r.paragraph == 4));
        assert_eq!(index[0].target, Some((1, 2, 3)));
        assert_eq!(index[1].preview_kind(), "unavailable");
    }

    #[test]
    fn unheaded_index_locator_only_identifies_its_own_row() {
        let lines = ["目录", "前言 1", "词条 12，13", "总计 21，22"].map(String::from);
        let mut links = vec![
            test_link("chapter_nav", 1, 0, "前言"),
            test_link("index", 2, 3, "12"),
        ];
        expand(
            BTreeMap::new(),
            &HashMap::from([("mixed", (0, lines.as_slice()))]),
            &PrintedPages::default(),
            &mut links,
        );
        assert_eq!(links.len(), 3);
        assert_eq!(links[0].kind, "chapter_nav");
        assert_eq!(links[1].target, Some((1, 2, 3)));
        assert_eq!(links[2].preview_kind(), "unavailable");
        for link in &links[1..] {
            assert_eq!(link.paragraph, 2);
            assert_eq!(link.preview().unwrap().term.as_deref(), Some("词条"));
        }
    }

    #[test]
    fn plain_text_index_uses_page_list_and_preserves_ambiguity() {
        let mut pages = PrintedPages::default();
        for (chapter, label) in [(1, "102"), (1, "102"), (2, "102"), (3, "105")] {
            pages.record(Page {
                doc: format!("ch{chapter}.xhtml"),
                fragment: format!("page_{label}"),
                label: label.into(),
                position: (chapter, 2, 3),
                text: page_text("🧪 真实正文", 3),
            });
        }
        let entries = parse_line(0, "炼金术 102–105，217");
        let targets = pages.lookup(&entries[0].label);
        assert_eq!(targets.len(), 3);
        assert_eq!(targets[0].text, "真实正文");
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

    #[test]
    fn repeated_locators_and_see_also_keep_their_own_source_spans() {
        let lines = [
            "索引",
            "𠮷，甲 12，12；另见：乙",
            "—子项 １２；参见 丙",
            "——次级 12，13",
            "—别名, see also Delta",
        ]
        .map(String::from);
        let plan = parse_index_chapter(&lines, "索引", false, true).unwrap();
        assert_eq!(
            plan.entries
                .iter()
                .map(|e| (e.term.as_str(), e.label.as_str()))
                .collect::<Vec<_>>(),
            [
                ("𠮷，甲", "12"),
                ("𠮷，甲", "12"),
                ("𠮷，甲", "另见：乙"),
                ("—子项", "１２"),
                ("—子项", "参见 丙"),
                ("——次级", "12"),
                ("——次级", "13"),
                ("—别名", "see also Delta")
            ]
        );
        for entry in &plan.entries {
            let units: Vec<_> = lines[entry.paragraph].encode_utf16().collect();
            assert_eq!(
                String::from_utf16(&units[entry.start..entry.end]).unwrap(),
                entry.label
            );
        }
        assert_ne!(plan.entries[0].start, plan.entries[1].start);
    }

    #[test]
    fn wrapped_terms_and_page_lists_keep_physical_paragraph_offsets() {
        let long = format!("𠮷，甲–乙{}，", "长词".repeat(180));
        let lines = [
            long.clone(),
            "续文—".into(),
            "末段, 12，".into(),
            "  13–15, 21".into(),
        ];
        let plan = parse_index_chapter(&lines, "Index", false, false).unwrap();
        assert_eq!(plan.entries.len(), 3);
        for e in &plan.entries {
            assert_eq!(e.term, format!("{long}续文—末段"));
        }
        assert_eq!(plan.entries[0].paragraph, 2);
        assert_eq!(plan.entries[1].paragraph, 3);
        assert_eq!(plan.entries[1].start, 2);
        assert_eq!(plan.entries[1].label, "13–15");

        let split = ["词条 12–", "  15，16"].map(String::from);
        let plan = parse_index_chapter(&split, "索引", false, false).unwrap();
        assert_eq!(plan.entries.len(), 3);
        assert_eq!(plan.entries[0].label, "12");
        assert_eq!(plan.entries[1].label, "15");
        assert_eq!(plan.entries[1].term, "词条");
        assert_eq!((plan.entries[1].paragraph, plan.entries[1].start), (1, 2));
    }

    #[test]
    fn explicit_navigation_and_paragraph_ids_do_not_become_index_targets() {
        let xml = roxmltree::Document::parse(
            "<body><p id='p12'>甲</p><p id='p-１２'>乙</p><a id='p12'/><p role='doc-pagebreak' title='12'/></body>"
        ).unwrap();
        let labels: Vec<_> = xml.root_element().children().map(printed_label).collect();
        assert_eq!(labels, [None, None, Some("12".into()), Some("12".into())]);
        let lines = ["词条 12，13".to_owned()];
        for kind in ["toc", "chapter_nav", "nav"] {
            let plan = parse_index_chapter(&lines, "索引", true, true).unwrap();
            let mut links = vec![Resolved {
                chapter: 0,
                paragraph: 0,
                start: 3,
                label: "12".into(),
                image: None,
                point: false,
                kind,
                doc: "ch".into(),
                fragment: String::new(),
                target: Some((1, 0, 0)),
                definition: None,
            }];
            expand(
                BTreeMap::from([(0, plan)]),
                &HashMap::from([("idx", (0, lines.as_slice()))]),
                &PrintedPages::default(),
                &mut links,
            );
            assert_eq!(links.len(), 2);
            assert_eq!(links[0].channel(), "navigation");
            assert_eq!(links[0].target, Some((1, 0, 0)));
            assert_eq!(links[1].label, "13");
            assert_eq!(links[1].channel(), "annotation");
            assert_eq!(links[1].target, None);
        }
    }

    #[test]
    fn numeric_prose_catalogues_and_bibliography_years_are_not_printed_pages() {
        let numbers = ["总计 12，13", "人数 45", "温度 35", "时间 23", "合计 60"].map(String::from);
        assert!(parse_index_chapter(&numbers, "正文", false, true).is_none());
        let contents = ["第一章 1", "第二章 12", "第三章 25"].map(String::from);
        assert!(parse_index_chapter(&contents, "目录", true, true).is_none());
        assert!(parse_index_chapter(&contents, "Index", false, true).is_none());
        let works = ["Doe, A., 2001", "Li, B., 2002", "Wu, C., 2003"].map(String::from);
        assert!(parse_index_chapter(&works, "参考文献", false, true).is_none());
        for text in [
            "正文 123",
            "2024年",
            "第12章",
            "1.25",
            "civil",
            "IIX",
            "12–9",
        ] {
            assert!(!is_page_reference(text), "{text}");
        }
        assert!(is_page_reference("第１２頁"));
        assert!(is_page_reference("pp. 12–14"));
    }

    #[test]
    fn full_definition_and_all_restarted_pages_reach_the_preview() {
        let first = format!("𠮷{}卷一末尾", "甲".repeat(450));
        let second = format!("{}卷二末尾", "乙".repeat(420));
        let lines = ["词条 12，13".to_owned()];
        let plan = parse_index_chapter(&lines, "索引", false, true).unwrap();
        let mut pages = PrintedPages::default();
        for (label, paragraph) in [("12", 0), ("１２", 1), ("13", 0)] {
            let body = if paragraph == 0 { &first } else { &second };
            pages.record(Page {
                doc: "body".into(),
                fragment: format!("page-{paragraph}"),
                label: label.into(),
                position: (1, paragraph, 0),
                text: body,
            });
        }
        let mut results = Vec::new();
        let body = [first.clone(), second.clone()];
        expand(
            BTreeMap::from([(0, plan)]),
            &HashMap::from([
                ("idx", (0, lines.as_slice())),
                ("body", (1, body.as_slice())),
            ]),
            &pages,
            &mut results,
        );
        assert_eq!(results[0].target, None);
        let candidates = &results[0].preview().unwrap().candidates;
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0]["body"], first);
        assert_eq!(candidates[1]["body"], second);
        assert_eq!(
            candidates[0]["excerpt"].as_str().unwrap().chars().count(),
            320
        );
        let def = results[1].definition.as_ref().unwrap();
        assert_eq!(def.body, first);
        assert!(!def.truncated);
        assert_eq!(results[1].candidate()["body"], first);
        assert_eq!(excerpt(&format!("{first}{HEIMU}隐"), 2), HEIMU);
    }
}
