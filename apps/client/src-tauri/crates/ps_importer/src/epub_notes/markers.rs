use super::lexicon;
use super::resolve::Definition;
use super::*;
use regex::Regex;
use std::sync::LazyLock;

static SUP_LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:[a-z]|[ivxlcdm]{1,8})$").unwrap());
// Only extract a short, delimited label here. The lexer determines whether
// it is a namespace. “① 注意事项” is ordinary note text.
static ATTRIBUTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[（(【\[［]?(\p{Han}{1,3})(?:[）)】\]］：:]|\s|$)").unwrap());
#[derive(Default)]
pub(super) struct Ranges {
    blocked: HashSet<usize>,
    titles: HashMap<usize, u8>,
    index: HashSet<usize>,
    backmatter: HashSet<usize>,
    linked: HashSet<usize>,
    definitions: HashSet<usize>,
    // Paragraph adjacency alone never proves a continuation. Use the XML
    // element's identity, including when two adjacent asides have the same role.
    containers: HashMap<usize, usize>,
    fragments: HashMap<usize, Vec<(usize, String)>>,
    returns: HashMap<usize, Vec<(usize, String)>>,
    list_items: HashSet<usize>,
    ordered: HashMap<usize, usize>,
    sup: HashMap<usize, Vec<(usize, usize)>>,
}
impl Ranges {
    pub(super) fn record(&mut self, n: Node, p: usize, byte: usize) {
        for a in n.ancestors().filter(|n| n.is_element()) {
            let meaning = semantic(a);
            if matches!(
                a.tag_name().name(),
                "code" | "pre" | "math" | "script" | "style"
            ) || matches!(role(a), Some("toc" | "copyright" | "code"))
                || navigation(a).is_some()
                || matches!(meaning, Some(Semantic::Group(_)))
            {
                self.blocked.insert(p);
            }
            if a.has_tag_name("a")
                && let Some(href) = a.attribute("href")
            {
                if matches!(meaning, Some(Semantic::Reference("backlink")))
                    || href
                        .rsplit_once('#')
                        .is_some_and(|(_, id)| reference_id(id))
                    || a.text().is_some_and(backlink)
                {
                    self.definitions.insert(p);
                    self.returns.entry(p).or_default().push((byte, href.into()));
                } else {
                    self.linked.insert(p);
                }
            }
            if let Some(level) = heading_level(a) {
                self.titles.insert(p, level);
            }
            let note_id = matches!(a.tag_name().name(), "aside" | "p" | "li" | "dd" | "div")
                && matches!(
                    identifier(a).and_then(conventional),
                    Some("footnote" | "endnote")
                );
            if note_id
                || !matches!(a.tag_name().name(), "a" | "span" | "sup" | "i" | "b")
                    && matches!(meaning, Some(Semantic::Definition(_)))
            {
                self.definitions.insert(p);
            }
            if (matches!(a.tag_name().name(), "aside" | "li" | "dd")
                || a.has_tag_name("div") && (note_id || note_role(a)))
                && !tokens(a).any(|t| {
                    matches!(
                        unprefixed(&t.to_ascii_lowercase()),
                        "footnotes" | "endnotes" | "rearnotes" | "notes"
                    )
                })
            {
                self.containers.entry(p).or_insert_with(|| a.range().start);
            }
            if !matches!(
                a.tag_name().name(),
                "html" | "body" | "main" | "section" | "article"
            ) && let Some(id) = identifier(a).filter(|s| !s.is_empty())
            {
                let ids = self.fragments.entry(p).or_default();
                if ids.last().is_none_or(|(at, _)| *at != byte) {
                    ids.push((byte, id.into()));
                }
            }
            if matches!(
                a.tag_name().name(),
                "html" | "body" | "main" | "section" | "article" | "nav" | "div"
            ) {
                for token in a
                    .attribute((OPS, "type"))
                    .into_iter()
                    .flat_map(str::split_ascii_whitespace)
                {
                    if token.eq_ignore_ascii_case("index") {
                        self.index.insert(p);
                    } else if token.eq_ignore_ascii_case("backmatter") {
                        self.backmatter.insert(p);
                    }
                }
                if a.attribute("role").is_some_and(|s| {
                    s.split_ascii_whitespace()
                        .any(|t| t.eq_ignore_ascii_case("doc-index"))
                }) {
                    self.index.insert(p);
                }
            }
            if a.has_tag_name("sup") {
                let len = a
                    .descendants()
                    .filter(|n| n.is_text())
                    .filter_map(|n| n.text())
                    .map(str::len)
                    .sum::<usize>();
                let spans = self.sup.entry(p).or_default();
                if spans.last().is_none_or(|v| v.1 <= byte) {
                    spans.push((byte, byte + len));
                }
            }
            if a.has_tag_name("li") && self.list_items.insert(p) {
                let continuation = p
                    .checked_sub(1)
                    .is_some_and(|prev| self.containers.get(&prev) == Some(&a.range().start));
                if !continuation && let Some(k) = crate::publisher_styles::list_ordinal(a) {
                    self.ordered.insert(p, k);
                }
            }
        }
    }
}
#[derive(Clone, Debug)]
struct Marker {
    ns: String,
    family: &'static str,
    value: String,
}
impl Marker {
    fn family_key(&self) -> &'static str {
        self.family.trim_start_matches("wide_")
    }

    // Callers group by normalized value first. Never cross two explicit
    // namespaces, even if the shapes of the badges match.
    fn score(&self, def: &Self) -> Option<usize> {
        if !self.ns.is_empty() && !def.ns.is_empty() && self.ns != def.ns {
            return None;
        }
        let equivalent = self.family_key() == def.family_key();
        let named_number = self.family == "decimal" && !self.ns.is_empty() && self.ns == def.ns;
        if !(equivalent || named_number || matches!(def.family, "decimal" | "sup")) {
            return None;
        }
        Some(
            1 + usize::from(equivalent)
                + 2 * usize::from(self.family == def.family)
                + 4 * usize::from(self.ns == def.ns),
        )
    }
}

// The shared lexer owns recognition, digit folding and context checks. Retain
// the printed shape as a tie-breaker within its broader families.
fn printed(m: lexicon::ParsedMarker<'_>) -> Marker {
    use lexicon::{MarkerFamily as F, MarkerNamespace as N};
    let ns = match m.namespace {
        N::Plain if m.raw.contains(['注', '註']) => "注",
        N::Plain => "",
        N::Translator => "译注",
        N::Original => "原注",
        N::Editor => "编注",
        N::Supplement => "补注",
        N::Author => "作者注",
        N::Collator => "校注",
        N::Footnote => "脚注",
        N::Endnote => "尾注",
        N::Commentary => "按",
    };
    let family = match m.family {
        F::Circled
            if m.raw
                .contains(|c| matches!(c, '⓿' | '❶'..='❿' | '⓫'..='⓴' | '➊'..='➓')) =>
        {
            "black"
        }
        F::Circled => "circle",
        F::Bracketed => match m.raw.chars().find(|c| "[［【〔{「〈〖".contains(*c)) {
            Some('［') => "wide_square",
            Some('【') => "lenticular",
            Some('〔') => "tortoise",
            Some('{') => "brace",
            Some('「') => "corner",
            Some('〈') => "angle",
            Some('〖') => "white",
            _ => "square",
        },
        F::Parenthesized if m.raw.contains('（') => "wide_parenthesis",
        F::Parenthesized if m.raw.contains('(') => "parenthesis",
        F::Parenthesized => "enclosed_parenthesis",
        F::Superscript => "sup",
        F::Prefixed => "decimal",
        F::Symbol => "symbol",
        F::Letter => "letter",
        F::Named => "named",
    };
    let value = match m.number {
        Some(n) => n.to_string(),
        None if m.family == F::Named => ns.to_owned(),
        None => m.raw.to_lowercase(),
    };
    Marker {
        ns: ns.into(),
        family,
        value,
    }
}

fn decimal_marker(raw: &str, sup: bool) -> Option<Marker> {
    let n @ 0..=999 = lexicon::normalize_number(raw)? else {
        return None;
    };
    Some(Marker {
        ns: String::new(),
        value: n.to_string(),
        family: if sup { "sup" } else { "decimal" },
    })
}

// Only DOM evidence may turn an ordinary number, Latin letter or bare
// attribution into a superscript. Adjacent <sup> nodes stay independent.
fn superscript(raw: &str) -> Option<Marker> {
    if raw.trim() != raw {
        return None;
    }
    if raw.starts_with(|c: char| matches!(c, '0'..='9' | '０'..='９')) {
        return decimal_marker(raw, true);
    }
    if SUP_LABEL.is_match(raw) {
        return Some(Marker {
            ns: String::new(),
            family: "letter",
            value: raw.to_ascii_lowercase(),
        });
    }
    named_label(raw)
}

fn named_label(label: &str) -> Option<Marker> {
    if label.len() > 12 {
        return None;
    }
    lexicon::parse_marker(&format!("【{label}】"))
        .filter(|m| m.family == lexicon::MarkerFamily::Named)
        .map(printed)
}

fn heading_namespace(title: &str) -> String {
    named_label(&normalize(title))
        .map(|m| m.ns)
        .filter(|ns| !matches!(ns.as_str(), "注" | "脚注" | "尾注"))
        .unwrap_or_default()
}

fn normalize(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
pub(super) fn notes_title(s: &str) -> bool {
    lexicon::is_notes_heading(s)
}
fn index_title(s: &str) -> bool {
    is_index_document_heading(s)
        || matches!(
            s.trim().to_ascii_lowercase().as_str(),
            "author index"
                | "事项索引"
                | "事項索引"
                | "术语索引"
                | "術語索引"
                | "词条索引"
                | "詞條索引"
        )
}

/// Return just the page locators, so a caller can distinguish the term from its links.
pub(super) fn index_entry_pattern(line: &str) -> Option<&str> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| {
        let page = r"[0-9０-９]{1,5}";
        let range = format!(r"{page}(?:\s*[-–—－]\s*{page})?");
        Regex::new(&format!(
            r"^(\p{{L}}[\p{{L}}\p{{M}}0-9０-９·’',，()（）\s-]*?)(?:\s+|[,，:：.．…·]+\s*)({range}(?:\s*[,，、;；]\s*{range})*)$"
        ))
        .unwrap()
    });
    let line = line.trim();
    if line.len() > 1024 || !line.ends_with(|c: char| matches!(c, '0'..='9' | '０'..='９')) {
        return None;
    }
    let entry = ENTRY.captures(line)?;
    let term = entry.get(1)?.as_str().trim();
    if term.chars().count() > 80
        || term.starts_with('第') && term.ends_with(['章', '节', '節', '卷', '篇'])
        || matches!(
            term.split_whitespace()
                .next()?
                .to_ascii_lowercase()
                .as_str(),
            "chapter" | "part" | "section" | "page" | "volume"
        )
    {
        return None;
    }
    Some(entry.get(2)?.as_str())
}

/// Use aligned paragraphs, just as the marker scanner does. A nested index
/// section in a mixed chapter only excludes its own paragraphs.
pub(super) fn is_index_chapter(title: &str, lines: &[String], ranges: &Ranges) -> bool {
    let mut paragraphs = lines
        .iter()
        .enumerate()
        .filter(|(_, s)| !s.trim().is_empty());
    let Some((first, opening)) = paragraphs.next() else {
        return false;
    };
    if ranges.index.contains(&first) && paragraphs.all(|(p, _)| ranges.index.contains(&p)) {
        return true;
    }
    // The resolver deliberately leaves notes and ordinary numeric tables to
    // the marker scanner when its printed-page parser declines a chapter.
    if notes_title(title) || notes_title(opening) {
        return false;
    }
    let named = index_title(title) || index_title(opening);
    let backmatter = ranges.backmatter.contains(&first);
    if named && backmatter {
        return true;
    }

    if !named
        && !backmatter
        && !matches!(
            title.trim().to_ascii_lowercase().as_str(),
            "" | "附录" | "附錄" | "appendix"
        )
    {
        return false;
    }

    // An isolated page number or a short list embedded in prose is weak evidence.
    let mut total = 0usize;
    let mut entries = 0usize;
    let mut previous = false;
    let mut consecutive = false;
    let mut detailed = false;
    for (p, line) in lines.iter().enumerate() {
        if line.trim().is_empty()
            || ranges.titles.contains_key(&p)
            || p == first && index_title(line)
        {
            continue;
        }
        total += 1;
        if let Some(pages) = index_entry_pattern(line) {
            entries += 1;
            consecutive |= previous;
            previous = true;
            if pages.contains([',', '，', '、', ';', '；', '-', '–', '—', '－']) {
                detailed = true;
            }
        } else {
            previous = false;
        }
    }
    consecutive && entries * 3 >= total * 2 && (named || detailed || entries >= 3)
}

struct Candidate {
    chapter: usize,
    p: usize,
    span: Range<usize>,
    label: String,
    marker: Marker,
    fragment: Option<String>,
}

/// Both paragraphs are zero-based. The end offset is exclusive in the last
/// paragraph, even for a preview shortened by MAX_BODY or hidden by HEIMU.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct DefinitionRange {
    pub(super) chapter: usize,
    pub(super) start_paragraph: usize,
    pub(super) start_utf16: usize,
    pub(super) end_paragraph: usize,
    pub(super) end_utf16: usize,
}

struct Def {
    range: DefinitionRange,
    scope: Option<String>,
    marker: Marker,
    fragment: String,
    returns: Vec<String>,
    text: String,
}

impl Def {
    fn returns_to(&self, doc: &str, source_doc: &str, source: &Candidate) -> bool {
        let Some(id) = source.fragment.as_deref() else {
            return false;
        };
        self.returns.iter().any(|href| {
            let Some((path, fragment)) = href.rsplit_once('#') else {
                return false;
            };
            if !percent_decode_str(fragment)
                .decode_utf8()
                .is_ok_and(|v| v == id)
            {
                return false;
            }
            if path.is_empty() {
                return source_doc == doc;
            }
            let Ok(path) = percent_decode_str(path).decode_utf8() else {
                return false;
            };
            let mut parts: Vec<_> = doc.split('/').collect();
            parts.pop();
            for part in path.split('/') {
                match part {
                    "." => {}
                    ".." => {
                        if parts.pop().is_none() {
                            return false;
                        }
                    }
                    "" => return false,
                    _ => parts.push(part),
                }
            }
            parts.into_iter().eq(source_doc.split('/'))
        })
    }
}

struct Block<'a> {
    rows: Range<usize>,
    start_utf16: usize,
    end_utf16: usize,
    first: &'a str,
    marker: Marker,
    scope: Option<String>,
    fragment: Option<String>,
    returns: Vec<String>,
}

impl Block<'_> {
    fn body(&self, lines: &[String]) -> String {
        // Inspect the whole definition, but never a different definition on
        // the same line. A later censored row also protects a truncated body.
        let rest = &lines[self.rows.start + 1..self.rows.end];
        if self.first.contains(HEIMU) || rest.iter().any(|s| s.contains(HEIMU)) {
            return HEIMU.into();
        }
        std::iter::once(self.first)
            .chain(rest.iter().map(|s| s.trim()))
            .filter(|s| !s.is_empty())
            .enumerate()
            .flat_map(|(i, s)| {
                let sep = if i == 0 { "" } else { "\n\n" };
                sep.chars().chain(s.chars())
            })
            .take(MAX_BODY + 1)
            .collect()
    }
}

impl Ranges {
    fn fragment(&self, p: usize, byte: usize) -> Option<String> {
        let ids = self.fragments.get(&p)?;
        let pos = ids.partition_point(|(at, _)| *at <= byte);
        Some(ids.get(pos.checked_sub(1)?)?.1.clone())
    }

    fn backlinks(&self, p: usize, bytes: Range<usize>) -> impl Iterator<Item = String> + '_ {
        self.returns
            .get(&p)
            .into_iter()
            .flatten()
            .filter(move |(at, _)| bytes.contains(at))
            .map(|(_, href)| href.clone())
    }
}

fn leading_marker<'a>(
    s: &'a str,
    spans: &[(usize, usize)],
    ordered: Option<&usize>,
) -> Option<(Marker, &'a str)> {
    if let Some(m) = lexicon::leading_marker(s) {
        return Some((printed(m), &s[m.end_byte..]));
    }
    let trimmed = s.trim_start();
    if let Some(&(start, end)) = spans.first()
        && start == s.len() - trimmed.len()
        && let Some(marker) = s.get(start..end).and_then(superscript)
    {
        return Some((marker, &s[end..]));
    }
    if let Some(ordinal) = ordered {
        return Some((decimal_marker(&ordinal.to_string(), false)?, s));
    }
    let tail = trimmed.trim_start_matches(|c: char| matches!(c, '0'..='9' | '０'..='９'));
    if tail.len() < trimmed.len()
        && (tail.starts_with(char::is_whitespace) || tail.starts_with([':', '：']))
    {
        return Some((
            decimal_marker(&trimmed[..trimmed.len() - tail.len()], false)?,
            tail,
        ));
    }
    let (label, body) = trimmed.split_once([':', '：'])?;
    if body.is_empty() {
        return None;
    }
    Some((named_label(label.trim())?, body))
}

fn only_markers(mut s: &str) -> bool {
    while let Some(m) = lexicon::leading_marker(s) {
        s = &s[m.end_byte..];
    }
    s.trim().is_empty()
}

fn in_formula(s: &str, start: usize, end: usize) -> bool {
    let operator = |c: char| matches!(c, '=' | '+' | '-' | '−' | '×' | '÷' | '^' | '±' | '≤' | '≥');
    s[..start].trim_end().ends_with(operator) || s[end..].trim_start().starts_with(operator)
}

fn attribute(marker: &mut Marker, text: &str, namespace: &str) {
    if marker.ns.is_empty() {
        marker.ns = ATTRIBUTION
            .captures(text)
            .and_then(|c| named_label(&c[1]))
            .map(|m| m.ns)
            .unwrap_or_else(|| namespace.to_owned());
    }
}

impl Ranges {
    // Split a printed run such as “③ 甲 ④ 乙 ⑤ 丙”. A run of badges
    // without intervening bodies is a source, not a set of definitions.
    fn split_line<'a>(
        &self,
        p: usize,
        line: &'a str,
        lead: (Marker, &'a str),
        scope: Option<&str>,
        namespace: &str,
        evidence: impl Fn(&Marker) -> bool,
    ) -> Vec<Block<'a>> {
        let (mut marker, rest) = lead;
        let mut body = line.len() - rest.len();
        let mut start = line.len() - line.trim_start().len();
        let mut offset = line[..start].encode_utf16().count();
        let mut blocks = Vec::new();
        let mut finish = |start: usize, body: usize, end: usize, marker: Marker| {
            let part = &line[start..end];
            let trimmed = part.trim_end();
            let end_utf16 = offset + trimmed.encode_utf16().count();
            blocks.push(Block {
                rows: p..p + 1,
                start_utf16: offset,
                end_utf16,
                first: line[body..end].trim(),
                marker,
                scope: scope.map(str::to_owned),
                fragment: self.fragments.get(&p).and_then(|ids| {
                    ids.binary_search_by_key(&start, |(at, _)| *at)
                        .ok()
                        .map(|i| ids[i].1.clone())
                }),
                returns: self.backlinks(p, start..end).collect(),
            });
            offset = end_utf16 + part[trimmed.len()..].encode_utf16().count();
        };
        for m in lexicon::scan_markers(line).take(MAX_REFERENCES) {
            if m.start_byte <= body || line[body..m.start_byte].trim().is_empty() {
                continue;
            }
            let mut next = printed(m);
            let tail = &line[m.end_byte..];
            let text = tail.trim_start();
            if text.is_empty() || text.starts_with(['。', '，', '、', '；', '！', '？', '.', ','])
            {
                continue;
            }
            attribute(&mut next, text, namespace);
            let separated = line[..m.start_byte].ends_with(char::is_whitespace)
                || tail.starts_with(char::is_whitespace)
                || text.starts_with([':', '：']);
            let consecutive = marker.family_key() == next.family_key()
                && marker
                    .value
                    .parse::<usize>()
                    .is_ok_and(|n| next.value.parse::<usize>() == Ok(n + 1));
            if !(consecutive || separated && evidence(&next)) {
                continue;
            }
            finish(start, body, m.start_byte, marker);
            start = m.start_byte;
            body = m.end_byte;
            marker = next;
        }
        finish(start, body, line.len(), marker);
        blocks
    }
}

#[derive(Default)]
pub(super) struct Index {
    titles: HashMap<String, Option<usize>>,
    defs: Vec<Def>,
    refs: Vec<Candidate>,
}
impl Index {
    /// Exact bounds in collection order, keyed by the same chapter, paragraph
    /// and UTF-16 start as Resolved::target. These survive body truncation.
    pub(super) fn definition_ranges(&self) -> impl Iterator<Item = DefinitionRange> + '_ {
        self.defs.iter().map(|d| d.range)
    }

    /// Return the original half-open paragraph ranges of nonempty unlinked
    /// definitions. Readers can separate these rows without renumbering anchors.
    pub(super) fn collect(
        &mut self,
        chapter: usize,
        title: &str,
        lines: &[String],
        ranges: Ranges,
    ) -> Vec<Range<usize>> {
        if is_index_chapter(title, lines, &ranges) {
            return vec![];
        }
        let initial = lines.iter().position(|s| !s.trim().is_empty());
        let first = initial.map(|i| lines[i].as_str()).unwrap_or("");
        for name in [title, first] {
            let key = normalize(name);
            if !key.is_empty() && key.len() <= 512 {
                self.titles
                    .entry(key)
                    .and_modify(|v| {
                        if *v != Some(chapter) {
                            *v = None
                        }
                    })
                    .or_insert(Some(chapter));
            }
        }
        if matches!(
            normalize(title).as_str(),
            "版权页" | "版权" | "版權頁" | "版權" | "copyright" | "copyrightpage"
        ) || first.contains("版权信息")
            || first.contains("版權資訊")
        {
            return vec![];
        }
        let heading = |p: usize, s: &str| {
            notes_title(s)
                && (ranges.titles.contains_key(&p)
                    || !lexicon::is_note_start_line(s) && !ranges.sup.contains_key(&p))
        };
        let central = notes_title(title) || initial.is_some_and(|p| heading(p, first));
        let mut scope = central.then(String::new);
        let mut section_level = None;
        let mut ns = heading_namespace(title);
        let mut seen: HashMap<String, Vec<usize>> = HashMap::new();
        let mut blocks: Vec<Block<'_>> = vec![];
        let mut count = 0;
        for (p, s) in lines.iter().enumerate() {
            if ranges.blocked.contains(&p) || ranges.index.contains(&p) || s.trim().is_empty() {
                continue;
            }
            if heading(p, s) {
                section_level = Some(ranges.titles.get(&p).copied().unwrap_or(6));
                ns = heading_namespace(s);
                continue;
            }
            if ranges.titles.contains_key(&p)
                || central && s.starts_with('第') && s.contains('章') && s.len() < 128
            {
                if central {
                    scope = Some(normalize(s));
                    ns = heading_namespace(title);
                } else if let (Some(level), Some(&heading)) = (section_level, ranges.titles.get(&p))
                    && heading <= level
                {
                    section_level = None;
                    ns.clear();
                }
                continue;
            }
            let explicit = central || section_level.is_some() || ranges.definitions.contains(&p);
            if !explicit && ranges.list_items.contains(&p) {
                continue;
            }
            let spans = ranges.sup.get(&p).map(Vec::as_slice).unwrap_or_default();
            let mut leading_run = false;
            if let Some((mut marker, rest)) = leading_marker(s, spans, ranges.ordered.get(&p)) {
                let text = rest.trim();
                attribute(&mut marker, text, &ns);
                let adjacent = lexicon::leading_marker(rest).is_some_and(|m| m.start_byte == 0);
                leading_run = only_markers(text) || adjacent;
                let ordinary = marker.ns.is_empty()
                    && marker.family == "decimal"
                    && !text.starts_with([':', '：']);
                let referenced = |m: &Marker| {
                    seen.get(&m.value).is_some_and(|refs| {
                        refs.iter().any(|&i| self.refs[i].marker.score(m).is_some())
                    })
                };
                let detached = text.is_empty()
                    && ranges
                        .containers
                        .get(&p)
                        .is_some_and(|id| ranges.containers.get(&(p + 1)) == Some(id));
                let plausible = !leading_run || detached;
                let implicit = !ordinary && plausible && referenced(&marker);
                if ranges.linked.contains(&p)
                    && (explicit
                        || implicit
                        || !ordinary && !leading_run && rest.starts_with(char::is_whitespace))
                {
                    continue;
                }
                if plausible && (explicit || implicit) {
                    blocks.extend(ranges.split_line(
                        p,
                        s,
                        (marker, rest),
                        scope.as_deref(),
                        &ns,
                        |m| explicit || referenced(m),
                    ));
                    continue;
                }
            } else if let Some(container) = ranges.containers.get(&p)
                && let Some(last) = blocks.last_mut()
                && last.rows.end == p
                && ranges.containers.get(&last.rows.start) == Some(container)
            {
                last.rows.end += 1;
                last.end_utf16 = s.trim_end().encode_utf16().count();
                last.returns.extend(ranges.backlinks(p, 0..s.len()));
                continue;
            }
            if explicit || count >= MAX_REFERENCES {
                continue;
            }
            let remaining = MAX_REFERENCES - count;
            let mut found: Vec<_> = lexicon::scan_markers(s)
                .take(remaining)
                .map(|m| (m.start_byte, m.end_byte, printed(m)))
                .collect();
            for &(start, end) in spans {
                if found.len() == remaining {
                    break;
                }
                if let Some(marker) = s.get(start..end).and_then(superscript) {
                    found.push((start, end, marker));
                }
            }
            found.sort_unstable_by_key(|&(start, end, _)| (start, std::cmp::Reverse(end)));
            let mut prev = 0;
            let mut previous_sup_end = None;
            let mut offset = 0;
            for (start, end, marker) in found {
                if start < prev {
                    continue;
                }
                let label = &s[start..end];
                let sup = spans
                    .get(spans.partition_point(|&(_, b)| b <= start))
                    .is_some_and(|&(a, b)| a <= start && end <= b);
                let adjacent_sup = sup && previous_sup_end == Some(start);
                let before = s[..start].chars().next_back();
                if marker.family == "decimal" && marker.ns.is_empty()
                    || marker.family == "letter"
                        && !adjacent_sup
                        && before.is_some_and(|c| c.is_ascii_alphanumeric())
                {
                    continue;
                }
                if before.is_none() && marker.ns.is_empty() && !leading_run
                    || sup
                        && (s[end..].starts_with(['年', '月', '日']) || in_formula(s, start, end))
                    || (marker.family == "sup" || marker.family == "decimal")
                        && !adjacent_sup
                        && before.is_some_and(|c| {
                            c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '=' | '^')
                        })
                {
                    continue;
                }
                let start_utf16 = offset + s[prev..start].encode_utf16().count();
                offset = start_utf16 + label.encode_utf16().count();
                prev = end;
                previous_sup_end = sup.then_some(end);
                seen.entry(marker.value.clone())
                    .or_default()
                    .push(self.refs.len());
                self.refs.push(Candidate {
                    chapter,
                    p,
                    span: start_utf16..offset,
                    label: label.to_owned(),
                    marker,
                    fragment: ranges.fragment(p, start),
                });
                count += 1;
            }
        }
        let mut covered = Vec::with_capacity(blocks.len());
        for block in blocks {
            let text = block.body(lines);
            if !text.is_empty() {
                let p = block.rows.start;
                let start = block.start_utf16;
                let fragment = match block.fragment {
                    Some(id) => id,
                    _ if start == 0 => format!(":paragraph:{p}"),
                    _ => format!(":paragraph:{p}:{start}"),
                };
                self.defs.push(Def {
                    range: DefinitionRange {
                        chapter,
                        start_paragraph: p,
                        start_utf16: start,
                        end_paragraph: block.rows.end - 1,
                        end_utf16: block.end_utf16,
                    },
                    scope: block.scope,
                    marker: block.marker,
                    fragment,
                    returns: block.returns,
                    text,
                });
                covered.push(block.rows);
            }
        }
        covered
    }
    pub(super) fn resolve(
        &self,
        chapters: &HashMap<&str, (usize, &[String])>,
        toc: &HashSet<usize>,
        out: &mut Vec<Resolved>,
    ) {
        let paths: HashMap<_, _> = chapters.iter().map(|(&path, &(i, _))| (i, path)).collect();
        let mut index = HashMap::<(Option<usize>, &str), Vec<&Def>>::new();
        for d in &self.defs {
            if toc.contains(&d.range.chapter) {
                continue;
            }
            let chapter = match d.scope.as_deref() {
                None => Some(d.range.chapter),
                Some("") => None,
                Some(name) => {
                    let Some(&Some(chapter)) = self.titles.get(name) else {
                        continue;
                    };
                    Some(chapter)
                }
            };
            index.entry((chapter, &d.marker.value)).or_default().push(d);
        }
        let mut occupied: HashMap<_, Vec<_>> = HashMap::new();
        let mut definitions = HashSet::new();
        let mut counts = HashMap::<usize, usize>::new();
        for r in out.iter() {
            if r.definition.is_some() {
                *counts.entry(r.chapter).or_default() += 1;
            }
            if r.definition.is_some()
                && matches!(r.kind, "footnote" | "endnote")
                && let Some((chapter, paragraph, 0)) = r.target
            {
                definitions.insert((chapter, paragraph));
            }
            // Only text links occupy source units. The same ※ can be either
            // a point's display label or one literal UTF-16 unit in the text.
            if r.point || r.image.is_some() || r.label.is_empty() {
                continue;
            }
            occupied
                .entry((r.chapter, r.paragraph))
                .or_default()
                .push(r.start..r.start + r.label.encode_utf16().count());
        }
        let eligible = |c: &&Candidate| {
            !toc.contains(&c.chapter)
                && !definitions.contains(&(c.chapter, c.p))
                && !occupied.get(&(c.chapter, c.p)).is_some_and(|spans| {
                    spans
                        .iter()
                        .any(|s| s.start < c.span.end && c.span.start < s.end)
                })
        };
        let mut owners = HashMap::new();
        for c in self.refs.iter().filter(eligible) {
            owners
                .entry((&c.marker.value, &c.marker.ns, c.marker.family_key()))
                .and_modify(|owner| {
                    if *owner != Some(c.chapter) {
                        *owner = None;
                    }
                })
                .or_insert(Some(c.chapter));
        }
        let mut bodies = HashMap::new();
        let mut selected = Vec::new();
        for c in self.refs.iter().filter(eligible) {
            let m = &c.marker;
            let count = counts.entry(c.chapter).or_default();
            if *count >= MAX_REFERENCES {
                continue;
            }
            let Some(&source_doc) = paths.get(&c.chapter) else {
                continue;
            };
            selected.clear();
            let mut best = (false, false, 0);
            for scope in [Some(c.chapter), None] {
                let Some(defs) = index.get(&(scope, &m.value)) else {
                    continue;
                };
                for &d in defs {
                    let range = d.range;
                    let Some(&doc) = paths.get(&range.chapter) else {
                        continue;
                    };
                    let Some(shape) = m.score(&d.marker) else {
                        continue;
                    };
                    let backlink = d.returns_to(doc, source_doc, c);
                    if !backlink && range.chapter == c.chapter && range.start_paragraph <= c.p {
                        continue;
                    }
                    let score = (backlink, scope.is_some(), shape);
                    if score > best {
                        best = score;
                        selected.clear();
                    }
                    if score == best && selected.len() < 128 {
                        selected.push((scope, d, doc));
                    }
                }
            }
            // A single unscoped note cannot bind a number that was restarted
            // in another chapter. Exact backlinks still identify their source.
            if selected.is_empty()
                || selected.len() == 1
                    && !best.0
                    && !best.1
                    && owners[&(&m.value, &m.ns, m.family_key())] != Some(c.chapter)
            {
                continue;
            }
            *count += 1;
            let mut matches = selected.iter().map(|&(scope, d, doc)| {
                let r = d.range;
                let target = (r.chapter, r.start_paragraph, r.start_utf16);
                let def = bodies.entry(target).or_insert_with(|| {
                    let series = format!(
                        "{}:{}:{}",
                        scope.map_or("book".into(), |v| v.to_string()),
                        d.marker.ns,
                        d.marker.family
                    );
                    Definition::new(&d.text, series, d.marker.value.clone())
                });
                Resolved {
                    chapter: c.chapter,
                    paragraph: c.p,
                    start: c.span.start,
                    label: c.label.clone(),
                    image: None,
                    point: false,
                    kind: if d.scope.is_some() {
                        "endnote"
                    } else {
                        "footnote"
                    },
                    doc: doc.into(),
                    fragment: d.fragment.clone(),
                    target: Some(target),
                    definition: Some(def.clone()),
                }
            });
            if let Some(mut first) = matches.next() {
                for candidate in matches {
                    first.add_candidate(&candidate);
                }
                out.push(first);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    fn ranges(xml: &str, lines: &[String]) -> Ranges {
        let doc = roxmltree::Document::parse(xml).unwrap();
        let mut ranges = Ranges::default();
        let mut last = None;
        assert!(walk_text(
            doc.root_element(),
            lines,
            true,
            |n, p, byte, _, _| {
                if last != Some((n.id(), p)) {
                    ranges.record(n, p, byte);
                    last = Some((n.id(), p));
                }
            }
        ));
        ranges
    }

    fn resolve(lines: &[String], ranges: Ranges, mut links: Vec<Resolved>) -> Vec<Resolved> {
        let mut index = Index::default();
        index.collect(0, "正文", lines, ranges);
        let chapters = HashMap::from([("chapter", (0, lines))]);
        index.resolve(&chapters, &HashSet::new(), &mut links);
        links
    }

    fn link(start: usize, label: &str) -> Resolved {
        Resolved {
            chapter: 0,
            paragraph: 0,
            start,
            label: label.into(),
            image: None,
            point: false,
            kind: "footnote",
            doc: "notes".into(),
            fragment: "n".into(),
            target: None,
            definition: None,
        }
    }

    #[test]
    fn ordinary_prose_after_a_definition_can_still_contain_references() {
        let text = lines(&[
            "𠮷[1]［２］③",
            "正文仍在这里。",
            "［１］ 第一段。",
            "续段也提及③。",
            "再续一段。",
            "[2] 第二条。",
            "③ 第三条。",
            "末段。",
        ]);
        let mut index = Index::default();
        let covered = index.collect(0, "正文", &text, Ranges::default());
        assert_eq!(covered, [2..3, 5..6, 6..7]);
        assert_eq!(index.defs.len(), 3);
        assert_eq!(index.defs[0].text, "第一段。");
        assert_eq!(index.defs[2].text, "第三条。");
        let out = resolve(&text, Ranges::default(), vec![]);
        assert_eq!(
            out.iter()
                .map(|r| (r.paragraph, r.start, r.target))
                .collect::<Vec<_>>(),
            [
                (0, 2, Some((0, 2, 0))),
                (0, 5, Some((0, 5, 0))),
                (0, 8, Some((0, 6, 0))),
                (3, 5, Some((0, 6, 0)))
            ]
        );
    }

    #[test]
    fn isolated_sources_do_not_take_the_following_prose_as_their_body() {
        let text = lines(&[
            "序文。",
            "[1]",
            "紧接的正文②。",
            "③［４］下一句。",
            "注释",
            "［１］",
            "第一条的正文。",
            "续段提及②。",
            "② 第二条。",
            "③ 第三条。",
            "[4] 第四条。",
        ]);
        let xml = "<body><p>序文。</p><p>[1]</p><p>紧接的正文②。</p><p>③［４］下一句。</p>
            <h2>注释</h2><aside role='doc-footnote'><p>［１］</p>
            <p>第一条的正文。</p><p>续段提及②。</p></aside><p>② 第二条。</p>
            <p>③ 第三条。</p><p>[4] 第四条。</p></body>";
        let out = resolve(&text, ranges(xml, &text), vec![]);
        let refs: Vec<_> = out
            .iter()
            .map(|r| (r.paragraph, r.start, r.target))
            .collect();
        assert_eq!(
            refs,
            [
                (1, 0, Some((0, 5, 0))),
                (2, 5, Some((0, 8, 0))),
                (3, 0, Some((0, 9, 0))),
                (3, 1, Some((0, 10, 0)))
            ]
        );
    }

    #[test]
    fn unnamed_tie_has_one_ambiguous_link_while_named_sources_are_unique() {
        let text = lines(&[
            "甲①、译注①、原注①、编注2、注3。",
            "章末注",
            "① 譯註：译者说明",
            "① 原注：原作者说明",
            "編註２ 编辑说明",
            "注3 普通说明",
        ]);
        let out = resolve(&text, Ranges::default(), vec![]);
        let refs: Vec<_> = out
            .iter()
            .map(|r| (r.label.as_str(), r.start, r.target))
            .collect();
        assert_eq!(
            refs,
            [
                ("①", 1, Some((0, 2, 0))),
                ("译注①", 3, Some((0, 2, 0))),
                ("原注①", 7, Some((0, 3, 0))),
                ("编注2", 11, Some((0, 4, 0))),
                ("注3", 15, Some((0, 5, 0)))
            ]
        );
    }

    #[test]
    fn compact_repeated_definitions_end_at_their_own_paragraph() {
        let text = lines(&[
            "正文[5]。",
            "[5]",
            "后续正文。",
            "[5]甲",
            "甲的续段也提到[5]。",
            "[5]乙",
            "乙的续段。",
            "[5] 丙",
        ]);
        let mut index = Index::default();
        assert_eq!(
            index.collect(0, "正文", &text, Ranges::default()),
            [3..4, 5..6, 7..8]
        );
        assert_eq!(index.defs[0].text, "甲");
        assert_eq!(index.defs[1].text, "乙");
        assert_eq!(index.defs[2].text, "丙");
    }

    #[test]
    fn repeated_numbers_do_not_fall_through_to_an_unscoped_book_note() {
        let local = lines(&["原文[1][2]", "[1] 甲", "[1] 乙", "[2] 丙"]);
        let distant = lines(&["尾注", "[1] 丁"]);
        let mut index = Index::default();
        index.collect(0, "本章", &local, Ranges::default());
        index.collect(1, "尾注", &distant, Ranges::default());
        let mut out = vec![];
        let chapters = HashMap::from([
            ("local", (0, local.as_slice())),
            ("notes", (1, distant.as_slice())),
        ]);
        index.resolve(&chapters, &HashSet::new(), &mut out);
        assert_eq!(
            out.iter().map(|r| r.target).collect::<Vec<_>>(),
            [Some((0, 1, 0)), Some((0, 3, 0))]
        );
    }

    #[test]
    fn standalone_badges_cannot_borrow_prose_without_a_note_container() {
        let text = lines(&[
            "行文[1]②",
            "[1]",
            "接着说。",
            "［１］",
            "解释甲",
            "续甲",
            "②",
            "解释乙",
        ]);
        let mut index = Index::default();
        assert!(
            index
                .collect(0, "正文", &text, Ranges::default())
                .is_empty()
        );
        assert!(resolve(&text, Ranges::default(), vec![]).is_empty());
    }

    #[test]
    fn detached_tail_reference_and_unreferenced_neighbor_keep_their_own_rows() {
        let text = lines(&["甲[1]", "[1] 解释", "[2] 无引用", "续段"]);
        let mut index = Index::default();
        assert_eq!(
            index.collect(0, "正文", &text, Ranges::default()),
            std::slice::from_ref(&(1..2))
        );
        assert_eq!(index.defs[0].text, "解释");
        let text = lines(&["甲[1]", "[1]"]);
        let mut index = Index::default();
        assert!(
            index
                .collect(0, "正文", &text, Ranges::default())
                .is_empty()
        );
        assert_eq!(index.refs.len(), 2);
    }

    #[test]
    fn named_labels_and_superscripts_are_distinct_from_ordinary_words() {
        let text = lines(&[
            "正文【注】[译注]编注",
            "注意事项与编注工作。",
            "注释",
            "注：说明",
            "譯註：译文",
            "【編註】 说明",
        ]);
        let xml = "<body><p>正文【注】[译注]<sup>编注</sup></p><p>注意事项与编注工作。</p>
            <h2>注释</h2><p>注：说明</p><p>譯註：译文</p><p>【編註】 说明</p></body>";
        let out = resolve(&text, ranges(xml, &text), vec![]);
        assert_eq!(
            out.iter()
                .map(|r| (r.label.as_str(), r.target))
                .collect::<Vec<_>>(),
            [
                ("【注】", Some((0, 3, 0))),
                ("[译注]", Some((0, 4, 0))),
                ("编注", Some((0, 5, 0)))
            ]
        );
    }

    #[test]
    fn unstructured_note_stops_before_two_prose_paragraphs_and_a_heading() {
        let text = lines(&[
            "前文①",
            "① 注文",
            "正文第一段",
            "正文第二段[黑幕]",
            "下一节",
        ]);
        let xml = "<body><p>前文①</p><p>① 注文</p><p>正文第一段</p>
            <p>正文第二段[黑幕]</p><h2>下一节</h2></body>";
        let mut index = Index::default();
        assert_eq!(
            index.collect(0, "正文", &text, ranges(xml, &text)),
            std::slice::from_ref(&(1..2))
        );
        let def = &index.defs[0];
        assert_eq!(def.text, "注文");
        assert_eq!((def.range.end_paragraph, def.range.end_utf16), (1, 4));
    }

    #[test]
    fn adjacent_asides_and_headings_end_even_a_structured_definition() {
        let text = lines(&[
            "甲①②",
            "① 解释",
            "续𠮷",
            "未编号",
            "② 第二条",
            "小节",
            "正文",
        ]);
        let xml = "<body><p>甲①②</p><aside role='doc-footnote'><p>① 解释</p><p>续𠮷</p></aside>
            <aside role='doc-footnote'><p>未编号</p><p>② 第二条</p>
            <h3>小节</h3><p>正文</p></aside></body>";
        let mut index = Index::default();
        assert_eq!(
            index.collect(0, "正文", &text, ranges(xml, &text)),
            [1..3, 4..5]
        );
        let def = &index.defs[0];
        assert_eq!(def.text, "解释\n\n续𠮷");
        assert_eq!((def.range.end_paragraph, def.range.end_utf16), (2, 3));
        assert_eq!(index.defs[1].text, "第二条");
    }

    #[test]
    fn three_definitions_on_one_line_have_distinct_utf16_ranges_and_previews() {
        let text = lines(&["𠮷③④⑤", "③ 𠮷 ④ 甲 ⑤ 末", "正文"]);
        let mut index = Index::default();
        index.collect(0, "正文", &text, Ranges::default());
        let actual: Vec<_> = index
            .defs
            .iter()
            .map(|d| {
                let r = d.range;
                (
                    d.text.as_str(),
                    r.start_paragraph,
                    r.start_utf16,
                    r.end_paragraph,
                    r.end_utf16,
                )
            })
            .collect();
        assert_eq!(
            actual,
            [("𠮷", 1, 0, 1, 4), ("甲", 1, 5, 1, 8), ("末", 1, 9, 1, 12)]
        );
        let out = resolve(&text, Ranges::default(), vec![]);
        assert_eq!(
            out.iter().map(|r| (r.start, r.target)).collect::<Vec<_>>(),
            [
                (2, Some((0, 1, 0))),
                (3, Some((0, 1, 5))),
                (4, Some((0, 1, 9)))
            ]
        );
        assert_ne!(out[0].fragment, out[1].fragment);
        assert!(!Rc::ptr_eq(
            out[0].definition.as_ref().unwrap(),
            out[1].definition.as_ref().unwrap()
        ));

        let text = lines(&["③④⑤", "③甲④[黑幕]⑤丙"]);
        let mut index = Index::default();
        index.collect(0, "正文", &text, Ranges::default());
        assert_eq!(
            index
                .defs
                .iter()
                .map(|d| d.text.as_str())
                .collect::<Vec<_>>(),
            ["甲", HEIMU, "丙"]
        );
    }

    #[test]
    fn extended_labels_and_both_note_headings_use_the_shared_lexer() {
        for heading in ["注文", "註文"] {
            assert!(notes_title(heading));
            for label in [
                "①",
                "[3]",
                "［３］",
                "【３】",
                "〔３〕",
                "（３）",
                "³",
                "㉑",
                "❸",
                "注3",
            ] {
                let text = lines(&[&format!("𠮷{label}"), heading, &format!("{label} 解释")]);
                let out = resolve(&text, Ranges::default(), vec![]);
                assert_eq!(out.len(), 1, "{heading} {label}");
                assert_eq!(
                    (out[0].label.as_str(), out[0].start, out[0].target),
                    (label, 2, Some((0, 2, 0)))
                );
            }
        }
    }

    #[test]
    fn years_formulae_and_list_items_are_not_sources_even_with_matching_notes() {
        let text = lines(&[
            "[2026] 2026年3月",
            "x³ 2+（３）=5 x3",
            "普通项①",
            "注释",
            "³ 三",
            "（３） 三",
            "① 一",
        ]);
        let xml = "<body><p>[2026] 2026年3月</p><p>x³ 2+（３）=5 x<sup>3</sup></p>
            <ol><li>普通项①</li></ol><h2>注释</h2><p>³ 三</p><p>（３） 三</p><p>① 一</p></body>";
        assert!(resolve(&text, ranges(xml, &text), vec![]).is_empty());
    }

    #[test]
    fn repeated_numbers_stay_in_their_chapter_and_keep_all_source_spans() {
        let a = lines(&["甲[1]又[1]", "[1] 甲注"]);
        let b = lines(&["乙[1]", "[1] 乙注"]);
        let mut index = Index::default();
        index.collect(0, "一", &a, Ranges::default());
        index.collect(1, "二", &b, Ranges::default());
        let chapters = HashMap::from([("a", (0, a.as_slice())), ("b", (1, b.as_slice()))]);
        let mut out = vec![];
        index.resolve(&chapters, &HashSet::new(), &mut out);
        assert_eq!(
            out.iter()
                .map(|r| (r.doc.as_str(), r.start, r.target))
                .collect::<Vec<_>>(),
            [
                ("a", 1, Some((0, 1, 0))),
                ("a", 5, Some((0, 1, 0))),
                ("b", 1, Some((1, 1, 0)))
            ]
        );
        assert!(Rc::ptr_eq(
            out[0].definition.as_ref().unwrap(),
            out[1].definition.as_ref().unwrap()
        ));
    }

    #[test]
    fn exact_backlink_selects_the_right_fragment_among_equal_numbers() {
        let text = lines(&["甲[1]", "乙[1]", "[1] 乙注回", "[1] 甲注回"]);
        let xml = "<body><p id='fnref1'>甲[1]</p><p id='fnref2'>乙[1]</p>
            <aside id='fn2'><p>[1] 乙注<a href='#fnref2'>回</a></p></aside>
            <aside id='fn1'><p>[1] 甲注<a href='#fnref1'>回</a></p></aside></body>";
        let out = resolve(&text, ranges(xml, &text), vec![]);
        assert_eq!(
            out.iter()
                .map(|r| (r.paragraph, r.fragment.as_str(), r.target))
                .collect::<Vec<_>>(),
            [(0, "fn1", Some((0, 3, 0))), (1, "fn2", Some((0, 2, 0)))]
        );
    }

    #[test]
    fn continuation_boundaries_preserve_heimu_and_following_prose() {
        let text = lines(&["正文[1]", "[1] 解释", "隐藏[黑幕]", "正文②", "② 说明"]);
        let xml = "<body><p>正文[1]</p><aside role='doc-footnote'><p>[1] 解释</p>
            <p>隐藏[黑幕]</p></aside><p>正文②</p><p>② 说明</p></body>";
        let mut index = Index::default();
        assert_eq!(
            index.collect(0, "正文", &text, ranges(xml, &text)),
            [1..3, 4..5]
        );
        assert_eq!(index.defs[0].text, HEIMU);
        assert_eq!(index.refs[1].p, 3);
    }

    #[test]
    fn ordinary_rows_without_matching_evidence_are_never_hidden() {
        let text = lines(&["前言[1]", "① 列表", "2026年", "2. 项目", "[8] 书名", "③"]);
        let mut index = Index::default();
        assert!(
            index
                .collect(0, "正文", &text, Ranges::default())
                .is_empty()
        );
        assert!(resolve(&text, Ranges::default(), vec![]).is_empty());
    }

    #[test]
    fn unscoped_book_notes_cannot_assign_a_restarted_number_across_chapters() {
        let a = lines(&["甲[1]"]);
        let b = lines(&["乙[1]"]);
        let central = lines(&["尾注", "[1] 无章名"]);
        let mut index = Index::default();
        index.collect(0, "一", &a, Ranges::default());
        index.collect(1, "二", &b, Ranges::default());
        index.collect(2, "尾注", &central, Ranges::default());
        let chapters = HashMap::from([
            ("a", (0, a.as_slice())),
            ("b", (1, b.as_slice())),
            ("n", (2, central.as_slice())),
        ]);
        let mut out = vec![];
        index.resolve(&chapters, &HashSet::new(), &mut out);
        assert!(out.is_empty());
    }

    #[test]
    fn icon_and_point_do_not_consume_the_next_superscript() {
        let text = lines(&["𠮷4", "⁴ 注文"]);
        let xml = r##"<body><p>𠮷<a href="#n"><img/></a><sup>4</sup></p><p>⁴ 注文</p></body>"##;
        for image in [Some(0), None] {
            let mut icon = link(2, "※");
            icon.point = true;
            icon.image = image;
            let out = resolve(&text, ranges(xml, &text), vec![icon]);
            assert_eq!(out.len(), 2);
            assert_eq!(out[0].image, image);
            assert!(out[0].point);
            assert_eq!((out[1].start, out[1].label.as_str()), (2, "4"));
            assert_eq!(out[1].target, Some((0, 1, 0)));
            assert_eq!(text[0], "𠮷4");
        }
    }

    #[test]
    fn adjacent_brackets_and_superscript_have_independent_spans() {
        for (source, start) in [("𠮷[5]⁴", 2), ("[5]⁴", 0)] {
            let text = lines(&[source, "[5] 五", "⁴ 四"]);
            let out = resolve(&text, Ranges::default(), vec![]);
            assert_eq!(out.len(), 2);
            assert_eq!((out[0].start, out[0].label.as_str()), (start, "[5]"));
            assert_eq!((out[1].start, out[1].label.as_str()), (start + 3, "⁴"));
            // Even an explicit link inside the brackets owns its source text.
            let out = resolve(&text, Ranges::default(), vec![link(start + 1, "5")]);
            assert_eq!(out.len(), 2);
            assert_eq!(out[1].label, "⁴");
        }
    }

    #[test]
    fn neighboring_sup_elements_split_only_at_element_boundaries() {
        let text = lines(&["𠮷54、54、x54", "⁵ 五", "⁴ 四", "⁵⁴ 五十四"]);
        let xml = r##"<body><p>𠮷<sup>5</sup><a href="#n"><img/></a><sup>4</sup>、
            <sup>54</sup>、x<sup>5</sup><sup>4</sup></p>
            <p>⁵ 五</p><p>⁴ 四</p><p>⁵⁴ 五十四</p></body>"##;
        let mut icon = link(3, "※");
        icon.point = true;
        icon.image = Some(0);
        let out = resolve(&text, ranges(xml, &text), vec![icon]);
        let actual: Vec<_> = out
            .iter()
            .filter(|r| !r.point)
            .map(|r| (r.start, r.label.as_str(), r.target))
            .collect();
        assert_eq!(
            actual,
            [
                (2, "5", Some((0, 1, 0))),
                (3, "4", Some((0, 2, 0))),
                (5, "54", Some((0, 3, 0))),
            ]
        );
    }

    #[test]
    fn reference_role_and_nested_index_do_not_hide_prose_notes() {
        let text = lines(&["甲[5]⁴", "附录⁴", "[5] 五", "⁴ 四"]);
        let xml = r##"<body><p role="doc-noteref">甲<a href="#n">[5]</a>⁴</p>
            <section role="doc-index"><p>附录⁴</p></section>
            <p>[5] 五</p><p>⁴ 四</p></body>"##;
        let out = resolve(&text, ranges(xml, &text), vec![link(1, "[5]")]);
        assert_eq!(out.len(), 2);
        assert_eq!((out[1].paragraph, out[1].start), (0, 4));
        assert_eq!(out[1].target, Some((0, 3, 0)));
    }

    #[test]
    fn literal_symbol_is_text_even_next_to_an_icon() {
        let text = lines(&["甲※⁴", "※ 说明", "⁴ 四"]);
        let mut icon = link(1, "※");
        icon.point = true;
        icon.image = Some(0);
        let out = resolve(&text, Ranges::default(), vec![icon]);
        assert_eq!(out.len(), 3);
        assert!(!out[1].point);
        assert_eq!((out[1].start, out[1].label.as_str()), (1, "※"));
        assert_eq!((out[2].start, out[2].label.as_str()), (2, "⁴"));
        let out = resolve(&text, Ranges::default(), vec![link(1, "※")]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].start, 2);
    }

    #[test]
    fn definitions_with_backlinks_and_continuations_never_emit_references() {
        let text = lines(&["甲⁴", "回注4", "续⁴", "[1] 另见⁴", "⁴ 四"]);
        let xml = r##"<body><p>甲⁴</p><aside id="fn1">
            <p><a href="#fnref1">回</a>注<sup>4</sup></p><p>续⁴</p></aside>
            <p>[1] <a href="#other">另见</a>⁴</p><p>⁴ 四</p></body>"##;
        let out = resolve(&text, ranges(xml, &text), vec![]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].target, Some((0, 4, 0)));
    }

    #[test]
    fn sibling_heading_reopens_prose_after_local_notes() {
        let text = lines(&["前文", "注释", "说明⁴", "后文", "乙⁴", "⁴ 四"]);
        let xml = "<body><h2>前文</h2><h2>注释</h2><p>说明⁴</p>
            <h2>后文</h2><p>乙⁴</p><p>⁴ 四</p></body>";
        let out = resolve(&text, ranges(xml, &text), vec![]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].paragraph, 4);
    }

    #[test]
    fn index_semantics_and_exact_backmatter_titles_exclude_prose_mentions() {
        let body = lines(&["甲⁴", "⁴ 四"]);
        for attr in ["epub:type='index'", "role='doc-index'"] {
            let xml = format!("<body xmlns:epub='{OPS}' {attr}><p>甲⁴</p><p>⁴ 四</p></body>");
            let context = ranges(&xml, &body);
            assert!(is_index_chapter("附录", &body, &context));
            assert!(resolve(&body, context, vec![]).is_empty());
        }
        let xml =
            format!("<body xmlns:epub='{OPS}' epub:type='backmatter'><p>甲⁴</p><p>⁴ 四</p></body>");
        let context = ranges(&xml, &body);
        for title in [
            "索引",
            "人名索引",
            "主题索引",
            "术语索引",
            "词条索引",
            "Index",
            "SUBJECT INDEX",
            "Name Index",
        ] {
            assert!(is_index_chapter(title, &body, &context), "{title}");
        }
        assert!(!is_index_chapter("索引的编排", &body, &context));
        let prose = lines(&["这里谈到索引⁴", "⁴ 说明"]);
        assert!(!is_index_chapter("第一章", &prose, &Ranges::default()));
        assert_eq!(resolve(&prose, Ranges::default(), vec![]).len(), 1);
    }

    #[test]
    fn numeric_rows_do_not_override_note_or_chapter_context() {
        let context = Ranges::default();
        let rows = lines(&["铜 12，38", "铁 102–105", "锌 217"]);
        assert!(!is_index_chapter("Chapter", &rows, &context));
        assert!(is_index_chapter("General Index", &rows, &context));
        let text = lines(&["甲⁴", "铜 12，38", "铁 102–105", "锌 217", "⁴ 四"]);
        let out = resolve(&text, Ranges::default(), vec![]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].target, Some((0, 4, 0)));
        let notes = lines(&["注1 12，38", "注2 102–105", "注3 217"]);
        assert!(!is_index_chapter("尾注", &notes, &context));
        let mut index = Index::default();
        index.collect(1, "尾注", &notes, context);
        assert_eq!(index.defs.len(), 3);
    }

    #[test]
    fn entry_runs_need_page_locators_and_consecutive_evidence() {
        let context = Ranges::default();
        assert_eq!(index_entry_pattern("词条……102–105"), Some("102–105"));
        assert_eq!(index_entry_pattern("River, 2, 4–8"), Some("2, 4–8"));
        assert_eq!(index_entry_pattern("人名　１２、２６"), Some("１２、２６"));
        for s in [
            "2026年",
            "102–105",
            "正文[5]⁴",
            "Chapter 1",
            "第一章 12",
            "见索引 9 页",
        ] {
            assert!(index_entry_pattern(s).is_none(), "{s}");
        }
        let entries = lines(&["人名 12、15", "地名 102–105"]);
        assert!(is_index_chapter("附录", &entries, &context));
        let mixed = lines(&["人名 12、15", "普通正文", "地名 102–105"]);
        assert!(!is_index_chapter("第一章", &mixed, &context));
    }
}
