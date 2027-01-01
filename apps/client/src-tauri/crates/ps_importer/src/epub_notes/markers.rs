use super::resolve::Definition;
use super::*;
use regex::Regex;
use std::sync::LazyLock;

// The family and namespace remain separate even when their numeric values coincide.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    let prefix = r"(?:作者注|作者註|[译譯编編校原脚腳尾]?[注註]|按)";
    let value =
        r"(?:[0-9０-９]+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[①-⑳㉑-㉟㊱-㊿❶-❿⑴-⒇]|\*{1,3}|[†‡§¶※]|[Ⅰ-ⅿ]|[ⁱⁿᵃ-ᵥᴬ-ᵂ])";
    Regex::new(&format!(
        r"{prefix}?(?:[\[［【〔(（{{「〈〖]{prefix}?{value}[\]］】〕)）}}」〉〗]|{value})"
    ))
    .unwrap()
});
static ALPHA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(?:[a-z]|[ivxlcdm]{1,8})$").unwrap());
#[derive(Default)]
pub(super) struct Ranges {
    blocked: HashSet<usize>,
    titles: HashSet<usize>,
    linked: HashSet<usize>,
    semantic: HashSet<usize>,
    ordered: HashMap<usize, usize>,
    sup: HashMap<usize, Vec<(usize, usize)>>,
}
impl Ranges {
    pub(super) fn record(&mut self, n: Node, p: usize, byte: usize) {
        for a in n.ancestors().filter(|n| n.is_element()) {
            if matches!(
                a.tag_name().name(),
                "code" | "pre" | "math" | "script" | "style"
            ) || matches!(role(a), Some("toc" | "copyright" | "code"))
                || navigation(a).is_some()
            {
                self.blocked.insert(p);
            }
            if a.has_tag_name("a") && a.has_attribute("href") {
                self.linked.insert(p);
            }
            if heading_level(a).is_some() {
                self.titles.insert(p);
            }
            if !matches!(a.tag_name().name(), "a" | "span" | "sup") && kind(a).is_some() {
                self.semantic.insert(p);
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
            _ => ns.push(match c {
                '譯' => '译',
                '編' => '编',
                '註' => '注',
                '腳' => '脚',
                v => v,
            }),
        }
    }
    if value.is_empty() || value.len() > 12 || value.parse::<usize>().is_ok_and(|n| n >= 1000) {
        return None;
    }
    Some(Marker { ns, family, value })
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
            | "校注"
            | "按"
            | "notes"
            | "endnotes"
            | "footnotes"
            | "译注"
            | "譯註"
            | "作者注"
            | "编注"
    )
}
struct Candidate {
    chapter: usize,
    p: usize,
    start: usize,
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
#[derive(Default)]
pub(super) struct Index {
    titles: HashMap<String, Option<usize>>,
    defs: Vec<Def>,
    refs: Vec<Candidate>,
}
impl Index {
    pub(super) fn collect(
        &mut self,
        chapter: usize,
        title: &str,
        lines: &[String],
        ranges: Ranges,
    ) {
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
            return;
        }
        let central = notes_title(title) || notes_title(first);
        let mut scope = central.then(String::new);
        let mut section = central;
        let mut ns = String::new();
        let mut tail = lines.len();
        for (p, s) in lines.iter().enumerate().rev() {
            if s.trim().is_empty() {
                continue;
            }
            if TOKEN
                .find(s)
                .is_some_and(|m| s[..m.start()].trim().is_empty())
                || ranges
                    .sup
                    .get(&p)
                    .is_some_and(|spans| spans.first().is_some_and(|s| s.0 == 0))
                || ranges.semantic.contains(&p)
                || ranges.ordered.contains_key(&p)
            {
                tail = p;
            } else {
                break;
            }
        }
        let mut count = 0;
        for (p, s) in lines.iter().enumerate() {
            if ranges.blocked.contains(&p) || s.trim().is_empty() {
                continue;
            }
            if notes_title(s) {
                section = true;
                ns = if s.contains("译") || s.contains("譯") {
                    "译注"
                } else if s.contains("作者") {
                    "作者注"
                } else if s.contains(['编', '編']) {
                    "编注"
                } else if matches!(s.as_str(), "原注" | "校注" | "按") {
                    s
                } else {
                    ""
                }
                .into();
                continue;
            }
            if ranges.titles.contains(&p)
                || central && s.starts_with('第') && s.contains('章') && s.len() < 128
            {
                if central {
                    scope = Some(normalize(s));
                }
                continue;
            }
            let explicit = ranges.semantic.contains(&p) || section;
            if !explicit && ranges.ordered.contains_key(&p) {
                continue;
            }
            let spans = ranges.sup.get(&p).map(Vec::as_slice).unwrap_or_default();
            let alpha = spans
                .first()
                .copied()
                .filter(|&(a, b)| a == 0 && s.get(..b).is_some_and(|t| ALPHA.is_match(t)));
            let first_match = TOKEN.find(s).filter(|m| s[..m.start()].trim().is_empty());
            let ordered = ranges.ordered.get(&p).filter(|_| explicit);
            if !ranges.linked.contains(&p)
                && (explicit || p >= tail)
                && let Some((mut marker, text)) = first_match
                    .and_then(|m| {
                        Some((
                            parse(
                                m.as_str(),
                                spans.iter().any(|&(a, b)| a <= m.start() && m.end() <= b),
                            )?,
                            s[m.end()..].trim(),
                        ))
                    })
                    .or_else(|| {
                        let (_, b) = alpha?;
                        Some((parse(&s[..b], true)?, s[b..].trim()))
                    })
                    .or_else(|| Some((parse(&ordered?.to_string(), false)?, s.trim())))
            {
                let ordinary = marker.ns.is_empty()
                    && marker.family == "decimal"
                    && !text.starts_with(['注', '註', '译', '譯', '按', ':', '：']);
                if !text.is_empty() && (explicit || !ordinary) && !text.starts_with('年') {
                    if marker.ns.is_empty() {
                        marker.ns = ns.clone();
                    }
                    self.defs.push(Def {
                        chapter,
                        p,
                        scope: scope.clone(),
                        marker,
                        text: text.chars().take(MAX_BODY + 1).collect(),
                    });
                    continue;
                }
            }
            if explicit || count >= MAX_REFERENCES {
                continue;
            }
            let mut found: Vec<_> = TOKEN
                .find_iter(s)
                .take(MAX_REFERENCES - count)
                .map(|m| (m.start(), m.end()))
                .collect();
            for &(start, end) in spans {
                if s.get(start..end).is_some_and(|v| ALPHA.is_match(v)) {
                    found.push((start, end));
                }
            }
            found.sort_unstable();
            let mut prev = 0;
            let mut offset = 0;
            for (start, end) in found {
                if count >= MAX_REFERENCES {
                    break;
                }
                let label = &s[start..end];
                let sup = spans.iter().any(|&(a, b)| start >= a && end <= b);
                let Some(marker) = parse(label, sup) else {
                    continue;
                };
                let before = s[..start].chars().next_back();
                if marker.family == "decimal" && marker.ns.is_empty()
                    || marker.family == "letter"
                        && before.is_some_and(|c| c.is_ascii_alphanumeric())
                {
                    continue;
                }
                if before.is_none() && marker.ns.is_empty()
                    || s[end..].starts_with(['年', '月', '日'])
                    || (marker.family == "sup" || marker.family == "decimal")
                        && before.is_some_and(|c| {
                            c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '=' | '^')
                        })
                {
                    continue;
                }
                offset += s[prev..start].encode_utf16().count();
                prev = start;
                self.refs.push(Candidate {
                    chapter,
                    p,
                    start: offset,
                    label: label.to_owned(),
                    marker,
                });
                count += 1;
            }
        }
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
        for r in out.iter() {
            occupied
                .entry((r.chapter, r.paragraph))
                .or_default()
                .push(r.start..r.start + r.label.encode_utf16().count());
        }
        let mut bodies = HashMap::new();
        for c in self.refs {
            if toc.contains(&c.chapter)
                || occupied
                    .get(&(c.chapter, c.p))
                    .is_some_and(|v| v.iter().any(|span| span.contains(&c.start)))
            {
                continue;
            }
            let m = &c.marker;
            for scope in [Some(c.chapter), None] {
                let Some(defs) = index.get(&(scope, &m.value)) else {
                    continue;
                };
                let mut best = 0;
                let mut selected = None;
                for &d in defs {
                    if d.chapter == c.chapter && d.p <= c.p {
                        continue;
                    }
                    if !m.ns.is_empty() && !d.marker.ns.is_empty() && m.ns != d.marker.ns {
                        continue;
                    }
                    let same = m.family == d.marker.family;
                    let equivalent = m.family.trim_start_matches("wide_")
                        == d.marker.family.trim_start_matches("wide_");
                    if !equivalent
                        && (!matches!(d.marker.family, "decimal" | "sup")
                            || m.family == "decimal" && m.ns.is_empty())
                    {
                        continue;
                    }
                    let score = 1
                        + usize::from(equivalent)
                        + 2 * usize::from(same)
                        + 4 * usize::from(m.ns == d.marker.ns);
                    if score > best {
                        best = score;
                        selected = Some(d)
                    } else if score == best {
                        selected = None
                    }
                }
                if let Some(d) = selected {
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
                        start: c.start,
                        label: c.label,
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
                    break;
                }
                if best > 0 {
                    break;
                }
            }
        }
    }
}
