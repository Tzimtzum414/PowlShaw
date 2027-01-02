use super::resolve::Definition;
use super::*;
use regex::Regex;
use std::sync::LazyLock;

// The family and namespace remain separate even when their numeric values coincide.
const PREFIX: &str = r"(?:作者[注註]|[译譯编編校原脚腳尾]?[注註]|按)";
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    let value =
        r"(?:[0-9０-９]+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[①-⑳㉑-㉟㊱-㊿❶-❿⑴-⒇]|\*{1,3}|[†‡§¶※]|[Ⅰ-ⅿ]|[ⁱⁿᵃ-ᵥᴬ-ᵂ])";
    Regex::new(&format!(
        r"{PREFIX}?(?:[\[［【〔(（{{「〈〖](?:{PREFIX}?{value}|{PREFIX})[\]］】〕)）}}」〉〗]|{value})"
    ))
    .unwrap()
});
static SUP_LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?i)^(?:[a-z]|[ivxlcdm]{{1,8}}|{PREFIX})$")).unwrap());
// A namespace after a badge must be delimited. “① 注意事项” is ordinary note text.
static ATTRIBUTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^[（(【\[［]?({PREFIX})(?:[）)】\]］：:]|\s|$)")).unwrap()
});
#[derive(Default)]
pub(super) struct Ranges {
    blocked: HashSet<usize>,
    titles: HashMap<usize, u8>,
    index: HashSet<usize>,
    backmatter: HashSet<usize>,
    linked: HashSet<usize>,
    definitions: HashSet<usize>,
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
                || matches!(
                    meaning,
                    Some(Semantic::Group(_) | Semantic::Reference("backlink"))
                )
            {
                self.blocked.insert(p);
            }
            if a.has_tag_name("a")
                && let Some(href) = a.attribute("href")
            {
                self.linked.insert(p);
                if href
                    .rsplit_once('#')
                    .is_some_and(|(_, id)| reference_id(id))
                    || a.text().is_some_and(backlink)
                {
                    self.definitions.insert(p);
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
            if a.has_tag_name("li")
                && let Some(k) = crate::publisher_styles::list_ordinal(a)
            {
                self.ordered.insert(p, k);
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

fn parse(s: &str, sup: bool) -> Option<Marker> {
    let mut ns = String::new();
    let mut family = if sup { "sup" } else { "decimal" };
    let mut value = String::new();
    for c in s.chars() {
        match c {
            '0'..='9' => value.push(c),
            '０'..='９' => value.push(char::from_digit(c as u32 - '０' as u32, 10)?),
            '⁰' | '¹' | '²' | '³' | '⁴' | '⁵' | '⁶' | '⁷' | '⁸' | '⁹' => {
                family = "sup";
                value.push(char::from_digit(
                    "⁰¹²³⁴⁵⁶⁷⁸⁹".chars().position(|v| v == c)? as u32,
                    10,
                )?);
            }
            '①'..='⑳' | '㉑'..='㉟' | '㊱'..='㊿' | '❶'..='❿' | '⑴'..='⒇' => {
                let (base, start, kind) = match c {
                    '①'..='⑳' => ('①', 1, "circle"),
                    '㉑'..='㉟' => ('㉑', 21, "circle"),
                    '㊱'..='㊿' => ('㊱', 36, "circle"),
                    '❶'..='❿' => ('❶', 1, "black"),
                    _ => ('⑴', 1, "enclosed_parenthesis"),
                };
                family = kind;
                value = (c as u32 - base as u32 + start).to_string();
            }
            '[' => family = "square",
            '［' => family = "wide_square",
            '【' => family = "lenticular",
            '〔' => family = "tortoise",
            '(' => family = "parenthesis",
            '（' => family = "wide_parenthesis",
            '{' => family = "brace",
            '「' => family = "corner",
            '〈' => family = "angle",
            '〖' => family = "white",
            ']' | '］' | '】' | '〕' | ')' | '）' | '}' | '」' | '〉' | '〗' => {}
            '*' | '†' | '‡' | '§' | '¶' | '※' => {
                family = "symbol";
                value.push(c);
            }
            'a'..='z' | 'A'..='Z' | 'Ⅰ'..='ⅿ' | 'ⁱ' | 'ⁿ' | 'ᵃ'..='ᵥ' | 'ᴬ'..='ᵂ' =>
            {
                family = "letter";
                value.extend(c.to_lowercase());
            }
            _ => ns.push(fold_namespace(c)),
        }
    }
    if value.is_empty() && !ns.is_empty() {
        family = "named";
        value.clone_from(&ns);
    }
    if value.is_empty() || value.len() > 12 || value.parse::<usize>().is_ok_and(|n| n >= 1000) {
        return None;
    }
    Some(Marker { ns, family, value })
}
fn fold_namespace(c: char) -> char {
    match c {
        '譯' => '译',
        '編' => '编',
        '註' => '注',
        '腳' => '脚',
        v => v,
    }
}

fn heading_namespace(title: &str) -> String {
    let folded: String = normalize(title).chars().map(fold_namespace).collect();
    match folded.as_str() {
        "译注" | "作者注" | "编注" | "原注" | "校注" | "按" => folded,
        _ => String::new(),
    }
}
fn normalize(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
pub(super) fn notes_title(s: &str) -> bool {
    matches!(
        normalize(s).as_str(),
        "尾注"
            | "尾註"
            | "注"
            | "注释"
            | "註釋"
            | "章末注"
            | "全书注释"
            | "注解"
            | "注釋"
            | "注記"
            | "註"
            | "脚注"
            | "腳註"
            | "腳注"
            | "編註"
            | "譯注"
            | "原注"
            | "原註"
            | "校注"
            | "校註"
            | "按"
            | "notes"
            | "endnotes"
            | "footnotes"
            | "译注"
            | "譯註"
            | "作者注"
            | "作者註"
            | "编注"
            | "編注"
            | "编註"
            | "译註"
    )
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
}
struct Def {
    chapter: usize,
    p: usize,
    scope: Option<String>,
    marker: Marker,
    text: String,
}

/// Keep aligned paragraph numbers until the whole definition has been seen.
/// In particular, a later censored paragraph protects the entire preview,
/// even if that paragraph is beyond the preview budget.
struct Block<'a> {
    rows: Range<usize>,
    first: &'a str,
    marker: Marker,
    scope: Option<String>,
}
impl Block<'_> {
    fn body(&self, lines: &[String]) -> String {
        let rows = &lines[self.rows.clone()];
        if rows.iter().any(|line| line.contains(HEIMU)) {
            return HEIMU.into();
        }
        std::iter::once(self.first)
            .chain(rows[1..].iter().map(|s| s.trim()))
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

fn leading_marker<'a>(
    s: &'a str,
    spans: &[(usize, usize)],
    ordered: Option<&usize>,
) -> Option<(Marker, &'a str)> {
    if let Some(m) = TOKEN.find(s).filter(|m| s[..m.start()].trim().is_empty()) {
        let sup = spans.iter().any(|&(a, b)| a <= m.start() && m.end() <= b);
        return Some((parse(m.as_str(), sup)?, &s[m.end()..]));
    }
    if let Some(&(0, b)) = spans.first()
        && let Some(label) = s.get(..b).filter(|label| SUP_LABEL.is_match(label))
    {
        return Some((parse(label, true)?, &s[b..]));
    }
    if let Some(ordinal) = ordered {
        return Some((parse(&ordinal.to_string(), false)?, s));
    }
    // A bare word in prose is never a reference. A colon can introduce the
    // body for a wrapped or superscript label such as 【译注】.
    let (label, body) = s.trim_start().split_once([':', '：'])?;
    if !body.is_empty() && notes_title(label) && ATTRIBUTION.is_match(label) {
        return Some((parse(label, false)?, body));
    }
    None
}

#[derive(Default)]
pub(super) struct Index {
    titles: HashMap<String, Option<usize>>,
    defs: Vec<Def>,
    refs: Vec<Candidate>,
}
impl Index {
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
                    || !TOKEN.is_match(s) && !ranges.sup.contains_key(&p))
        };
        let central = notes_title(title) || initial.is_some_and(|p| heading(p, first));
        let mut scope = central.then(String::new);
        let mut section_level = None;
        let mut ns = heading_namespace(title);
        let mut seen: HashMap<String, Vec<usize>> = HashMap::new();
        let mut blocks: Vec<Block<'_>> = vec![];
        let mut active = false;
        // An isolated earlier occurrence is still a source if the same badge
        // introduces a definition later, even across a full-width spelling.
        let mut last_lead = HashMap::new();
        let mut tail_start = 0;
        let mut followed_by_text = false;
        for (p, s) in lines.iter().enumerate().rev() {
            if ranges.blocked.contains(&p) || ranges.index.contains(&p) {
                followed_by_text = false;
                continue;
            }
            if s.trim().is_empty() {
                continue;
            }
            if ranges.titles.contains_key(&p) || heading(p, s) {
                tail_start = p + 1;
                break;
            }
            let spans = ranges.sup.get(&p).map(Vec::as_slice).unwrap_or_default();
            if let Some((m, rest)) = leading_marker(s, spans, None) {
                if !rest.trim().is_empty() || followed_by_text {
                    last_lead.entry((m.family_key(), m.value)).or_insert(p);
                }
                followed_by_text = false;
            } else {
                followed_by_text = true;
            }
        }
        let mut count = 0;
        for (p, s) in lines.iter().enumerate() {
            if ranges.blocked.contains(&p) || ranges.index.contains(&p) {
                active = false;
                continue;
            }
            if s.trim().is_empty() {
                continue;
            }
            if heading(p, s) {
                active = false;
                section_level = Some(ranges.titles.get(&p).copied().unwrap_or(6));
                ns = heading_namespace(s);
                continue;
            }
            if ranges.titles.contains_key(&p)
                || central && s.starts_with('第') && s.contains('章') && s.len() < 128
            {
                active = false;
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
            if !explicit && ranges.ordered.contains_key(&p) {
                active = false;
                continue;
            }
            let spans = ranges.sup.get(&p).map(Vec::as_slice).unwrap_or_default();
            if active && let Some(last) = blocks.last() {
                // Do not extend a semantic aside into the next ordinary paragraph.
                active = ranges.definitions.contains(&last.rows.start)
                    == ranges.definitions.contains(&p);
            }
            let lead = leading_marker(s, spans, ranges.ordered.get(&p));
            let mut leading_run = false;
            if let Some((mut marker, rest)) = lead {
                let text = rest.trim();
                let attribution = ATTRIBUTION.captures(text);
                if marker.ns.is_empty() {
                    marker.ns = attribution
                        .as_ref()
                        .map(|c| c[1].chars().map(fold_namespace).collect())
                        .unwrap_or_else(|| ns.clone());
                }
                // A source can be a whole paragraph, or a run right before prose.
                // Without a section heading, require an earlier matching reference
                // and a plausible definition boundary before taking continuations.
                let adjacent = TOKEN.find(rest).is_some_and(|m| m.start() == 0);
                let only_labels = text.is_empty()
                    || !text.chars().all(|c| matches!(c, '0'..='9' | '０'..='９'))
                        && TOKEN.find(text).is_some_and(|m| m.start() == 0)
                        && TOKEN.split(text).all(|part| part.trim().is_empty());
                leading_run = only_labels || adjacent;
                let ordinary = marker.ns.is_empty()
                    && marker.family == "decimal"
                    && !text.starts_with([':', '：']);
                let separated = rest.starts_with(char::is_whitespace)
                    || text.starts_with([':', '：'])
                    || attribution.is_some();
                let implicit = p >= tail_start
                    && !ordinary
                    && !adjacent
                    && (!only_labels || text.is_empty())
                    && (active && separated
                        || seen.get(&marker.value).is_some_and(|refs| {
                            refs.iter()
                                .any(|&i| self.refs[i].marker.score(&marker).is_some())
                        }))
                    // Only a standalone label needs the last-lead check before
                    // borrowing the next paragraph. "[5]text" has its own body.
                    && (!text.is_empty()
                        || last_lead.get(&(marker.family_key(), marker.value.clone())) == Some(&p));
                // An already linked definition need not have an unlinked
                // source. Its text must not produce a second marker either.
                if ranges.linked.contains(&p)
                    && (explicit
                        || implicit
                        || p >= tail_start && separated && !ordinary && !leading_run)
                {
                    active = false;
                    continue;
                }
                if (explicit || implicit) && !text.starts_with('年') {
                    blocks.push(Block {
                        rows: p..p + 1,
                        first: text,
                        scope: scope.clone(),
                        marker,
                    });
                    active = true;
                    continue;
                }
            }
            if active && let Some(last) = blocks.last_mut() {
                last.rows.end = p + 1;
                continue;
            }
            if explicit || count >= MAX_REFERENCES {
                continue;
            }
            // Flattening neighboring <sup> elements can turn two markers into
            // one number. Only split a numeric run at a recorded element edge.
            let mut sup_boundaries = spans
                .windows(2)
                .filter_map(|pair| (pair[0].1 == pair[1].0).then_some(pair[1].0))
                .peekable();
            let mut found = Vec::new();
            let remaining = MAX_REFERENCES - count;
            for m in TOKEN.find_iter(s).take(remaining) {
                let mut start = m.start();
                if m.as_str().chars().all(char::is_numeric) {
                    while let Some(edge) = sup_boundaries.next_if(|&edge| edge < m.end()) {
                        if start < edge && found.len() < remaining {
                            found.push((start, edge));
                            start = edge;
                        }
                    }
                }
                if found.len() == remaining {
                    break;
                }
                found.push((start, m.end()));
            }
            for &(start, end) in spans {
                if found.len() == remaining {
                    break;
                }
                if s.get(start..end).is_some_and(|v| SUP_LABEL.is_match(v)) {
                    found.push((start, end));
                }
            }
            found.sort_unstable();
            let mut prev = 0;
            let mut previous_sup_end = None;
            let mut offset = 0;
            for (start, end) in found {
                if count >= MAX_REFERENCES {
                    break;
                }
                let label = &s[start..end];
                let sup = spans
                    .get(spans.partition_point(|&(_, b)| b <= start))
                    .is_some_and(|&(a, b)| a <= start && end <= b);
                let adjacent_sup = sup && previous_sup_end == Some(start);
                let Some(marker) = parse(label, sup) else {
                    continue;
                };
                let before = s[..start].chars().next_back();
                if marker.family == "decimal" && marker.ns.is_empty()
                    || marker.family == "letter"
                        && !adjacent_sup
                        && before.is_some_and(|c| c.is_ascii_alphanumeric())
                {
                    continue;
                }
                if before.is_none() && marker.ns.is_empty() && !leading_run
                    || s[end..].starts_with(['年', '月', '日'])
                    || (marker.family == "sup" || marker.family == "decimal")
                        && !adjacent_sup
                        && before.is_some_and(|c| {
                            c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '=' | '^')
                        })
                {
                    continue;
                }
                offset += s[prev..start].encode_utf16().count();
                prev = start;
                previous_sup_end = sup.then_some(end);
                seen.entry(marker.value.clone())
                    .or_default()
                    .push(self.refs.len());
                self.refs.push(Candidate {
                    chapter,
                    p,
                    span: offset..offset + label.encode_utf16().count(),
                    label: label.to_owned(),
                    marker,
                });
                count += 1;
            }
        }
        let mut covered = Vec::with_capacity(blocks.len());
        for block in blocks {
            let text = block.body(lines);
            if !text.is_empty() {
                self.defs.push(Def {
                    chapter,
                    p: block.rows.start,
                    scope: block.scope,
                    marker: block.marker,
                    text,
                });
                covered.push(block.rows);
            }
        }
        covered
    }
    pub(super) fn resolve(
        self,
        chapters: &HashMap<&str, (usize, &[String])>,
        toc: &HashSet<usize>,
        out: &mut Vec<Resolved>,
    ) {
        let paths: HashMap<_, _> = chapters.iter().map(|(&path, &(i, _))| (i, path)).collect();
        let mut index = HashMap::<(Option<usize>, &str), Vec<&Def>>::new();
        for d in &self.defs {
            if toc.contains(&d.chapter) {
                continue;
            }
            let chapter = match d.scope.as_deref() {
                None => Some(d.chapter),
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
        // An unscoped central note cannot disambiguate numbering that restarts
        // in several chapters. Explicit chapter headings still bind normally.
        let mut owners = HashMap::new();
        for c in &self.refs {
            owners
                .entry(&c.marker.value)
                .and_modify(|owner| {
                    if *owner != Some(c.chapter) {
                        *owner = None;
                    }
                })
                .or_insert(Some(c.chapter));
        }
        let mut bodies = HashMap::new();
        let mut selected = Vec::new();
        for c in &self.refs {
            if toc.contains(&c.chapter)
                || definitions.contains(&(c.chapter, c.p))
                || occupied.get(&(c.chapter, c.p)).is_some_and(|spans| {
                    spans
                        .iter()
                        .any(|s| s.start < c.span.end && c.span.start < s.end)
                })
            {
                continue;
            }
            let m = &c.marker;
            let count = counts.entry(c.chapter).or_default();
            if *count >= MAX_REFERENCES {
                continue;
            }
            for scope in [Some(c.chapter), None] {
                if scope.is_none() && owners[&m.value] != Some(c.chapter) {
                    continue;
                }
                let Some(defs) = index.get(&(scope, &m.value)) else {
                    continue;
                };
                let mut best = 0;
                selected.clear();
                for &d in defs {
                    if d.chapter == c.chapter && d.p <= c.p {
                        continue;
                    }
                    let Some(score) = m.score(&d.marker) else {
                        continue;
                    };
                    if score > best {
                        best = score;
                        selected.clear();
                    }
                    if score == best && selected.len() <= MAX_REFERENCES - *count {
                        selected.push(d);
                    }
                }
                if selected.is_empty() {
                    continue;
                }
                // The reader groups annotations with the exact same source span.
                // Emit each best location with its own body, in publication order.
                // Never let the chapter limit turn a tie into a false singleton.
                if selected.len() > MAX_REFERENCES - *count {
                    break;
                }
                *count += selected.len();
                for d in &selected {
                    let key = paths[&d.chapter];
                    let series = format!(
                        "{}:{}:{}",
                        scope.map_or("book".into(), |v| v.to_string()),
                        d.marker.ns,
                        d.marker.family
                    );
                    let def = bodies
                        .entry((d.chapter, d.p))
                        .or_insert_with(|| Definition::new(&d.text, series, m.value.clone()));
                    out.push(Resolved {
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
                        doc: key.into(),
                        fragment: format!(":paragraph:{}", d.p),
                        target: Some((d.chapter, d.p, 0)),
                        definition: Some(def.clone()),
                    });
                }
                break;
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
    fn tail_definitions_keep_continuations_out_of_reference_scanning() {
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
        assert_eq!(covered, [2..5, 5..6, 6..8]);
        assert_eq!(index.defs.len(), 3);
        assert_eq!(
            index.defs[0].text,
            "第一段。\n\n续段也提及③。\n\n再续一段。"
        );
        assert_eq!(index.defs[2].text, "第三条。\n\n末段。");
        let out = resolve(&text, Ranges::default(), vec![]);
        assert_eq!(
            out.iter()
                .map(|r| (r.paragraph, r.start, r.target))
                .collect::<Vec<_>>(),
            [
                (0, 2, Some((0, 2, 0))),
                (0, 5, Some((0, 5, 0))),
                (0, 8, Some((0, 6, 0)))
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
        let out = resolve(&text, Ranges::default(), vec![]);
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
    fn mixed_badges_and_namespaces_keep_ties_at_the_same_source() {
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
                ("①", 1, Some((0, 3, 0))),
                ("译注①", 3, Some((0, 2, 0))),
                ("原注①", 7, Some((0, 3, 0))),
                ("编注2", 11, Some((0, 4, 0))),
                ("注3", 15, Some((0, 5, 0)))
            ]
        );
    }

    #[test]
    fn compact_repeated_definitions_keep_their_own_continuations() {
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
            [3..5, 5..7, 7..8]
        );
        assert_eq!(index.defs[0].text, "甲\n\n甲的续段也提到[5]。");
        assert_eq!(index.defs[1].text, "乙\n\n乙的续段。");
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
            [Some((0, 1, 0)), Some((0, 2, 0)), Some((0, 3, 0))]
        );
    }

    #[test]
    fn inferred_split_labels_need_prior_sources_and_do_not_steal_an_earlier_reference() {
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
        assert_eq!(
            index.collect(0, "正文", &text, Ranges::default()),
            [3..6, 6..8]
        );
        assert_eq!(index.defs[0].text, "解释甲\n\n续甲");
        assert_eq!(index.defs[1].text, "解释乙");
        let out = resolve(&text, Ranges::default(), vec![]);
        assert_eq!(
            out.iter().map(|r| r.paragraph).collect::<Vec<_>>(),
            [0, 0, 1]
        );
    }

    #[test]
    fn detached_tail_reference_and_unreferenced_neighbor_keep_their_own_rows() {
        let text = lines(&["甲[1]", "[1] 解释", "[2] 无引用", "续段"]);
        let mut index = Index::default();
        assert_eq!(
            index.collect(0, "正文", &text, Ranges::default()),
            [1..2, 2..4]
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
