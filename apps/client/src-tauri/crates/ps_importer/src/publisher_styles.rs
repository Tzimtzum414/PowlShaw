//! A small CSS subset. cssparser owns tokenization, escapes, block boundaries
//! and error recovery. Only normalized scalar values leave this module.
use super::*;
use crate::{
    archive::{Entries, decode_markup, read},
    publisher_fonts::Fonts,
};
use cssparser::{Delimiter, ParseError, Parser, ParserInput, Token};
use roxmltree::Node;
use serde_json::{Value as V, json};
use std::collections::HashMap;
use zip::ZipArchive;

mod boxes;
type Fields = HashMap<String, String>;
#[derive(Default)]
struct Compound {
    tag: String,
    id: String,
    classes: Vec<String>,
    direct: bool,
    adjacent: bool,
    attrs: Vec<(String, String, bool)>,
    pseudos: Vec<String>,
}
impl Compound {
    fn matches(&self, n: Node) -> bool {
        (self.tag.is_empty() || n.tag_name().name().eq_ignore_ascii_case(&self.tag))
            && (self.id.is_empty() || n.attribute("id") == Some(&self.id))
            && self.attrs.iter().all(|(name, value, token)| {
                let attr = if name == "epub:type" {
                    n.attribute(("http://www.idpf.org/2007/ops", "type"))
                } else {
                    n.attribute(name.as_str())
                };
                attr.is_some_and(|s| {
                    if *token {
                        s.split_ascii_whitespace().any(|v| v == value)
                    } else {
                        s == value
                    }
                })
            })
            && self.pseudos.iter().all(|p| {
                let same = |v: Node| {
                    v.is_element() && (!p.ends_with("of-type") || v.tag_name() == n.tag_name())
                };
                if p.starts_with("first") {
                    !n.prev_siblings().skip(1).any(same)
                } else {
                    !n.next_siblings().skip(1).any(same)
                }
            })
            && self.classes.iter().all(|c| {
                n.attribute("class")
                    .unwrap_or_default()
                    .split_ascii_whitespace()
                    .any(|v| v == c)
            })
    }
}
struct Selector(Vec<Compound>, usize);
impl Selector {
    fn parse(s: &str) -> Option<Self> {
        if s.len() > 256 {
            return None;
        }
        let mut parts = Vec::new();
        let mut score = 0;
        let mut direct = false;
        let mut adjacent = false;
        let normalized = s
            .replace("epub\\:type", "epub:type")
            .replace("epub|type", "epub:type")
            .replace('>', " > ")
            .replace('+', " + ");
        for word in normalized.split_ascii_whitespace() {
            if word == "+" {
                adjacent = true;
                continue;
            }
            if word == ">" {
                direct = true;
                continue;
            }
            if parts.len() >= 6 {
                return None;
            }
            let mut part = Compound {
                direct,
                adjacent,
                ..Default::default()
            };
            direct = false;
            adjacent = false;
            let mut rest = word;
            while !rest.is_empty() {
                if let Some(tail) = rest.strip_prefix('*') {
                    rest = tail;
                    continue;
                }
                if let Some(attr) = rest.strip_prefix('[') {
                    let (expr, tail) = attr.split_once(']')?;
                    let (name, val) = expr.split_once('=')?;
                    let token = name.ends_with('~');
                    let key = name.trim_end_matches('~');
                    if key != "epub:type"
                        && !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
                    {
                        return None;
                    }
                    part.attrs
                        .push((key.into(), val.trim_matches(['\'', '"']).into(), token));
                    score += 100;
                    rest = tail;
                    continue;
                }
                let prefix = rest.as_bytes()[0];
                if matches!(prefix, b'.' | b'#' | b':') {
                    rest = &rest[1..]
                }
                let end = rest.find(['.', '#', '[', ':']).unwrap_or(rest.len());
                let name = &rest[..end];
                if name.is_empty()
                    || !name
                        .chars()
                        .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
                {
                    return None;
                }
                match prefix {
                    b':' => {
                        if !matches!(
                            name,
                            "first-child" | "last-child" | "first-of-type" | "last-of-type"
                        ) {
                            return None;
                        }
                        score += 100;
                        part.pseudos.push(name.into())
                    }
                    b'#' => {
                        score += 10000;
                        part.id = name.into()
                    }
                    b'.' => {
                        score += 100;
                        part.classes.push(name.into())
                    }
                    _ => {
                        score += 1;
                        part.tag = name.into()
                    }
                }
                rest = &rest[end..];
            }
            parts.push(part);
        }
        (!parts.is_empty() && !direct && !adjacent).then_some(Self(parts, score))
    }
    fn matches(&self, mut node: Node) -> bool {
        let mut parts = self.0.iter().rev();
        let mut next = parts.next().unwrap();
        if !next.matches(node) {
            return false;
        }
        for part in parts {
            if next.adjacent {
                let Some(prev) = node.prev_sibling_element().filter(|n| part.matches(*n)) else {
                    return false;
                };
                node = prev;
                next = part;
                continue;
            }
            let Some(parent) = node
                .ancestors()
                .skip(1)
                .take(if next.direct { 1 } else { 32 })
                .find(|n| n.is_element() && part.matches(*n))
            else {
                return false;
            };
            node = parent;
            next = part;
        }
        true
    }
}

fn declarations(p: &mut Parser, face: bool) -> Fields {
    let mut fields = Fields::new();
    for _ in 0..128 {
        if p.is_exhausted() {
            break;
        }
        let _: Result<(), ParseError<'_, ()>> = p.parse_until_after(Delimiter::Semicolon, |v| {
            let name = v.expect_ident_cloned()?.to_ascii_lowercase();
            v.expect_colon()?;
            if !matches!(
                name.as_str(),
                "font-family"
                    | "font-style"
                    | "font-weight"
                    | "font-size"
                    | "line-height"
                    | "text-align"
                    | "text-indent"
                    | "letter-spacing"
                    | "white-space"
                    | "ruby-position"
                    | "writing-mode"
                    | "-epub-writing-mode"
                    | "-webkit-writing-mode"
                    | "text-emphasis-style"
                    | "text-emphasis"
                    | "-webkit-text-emphasis"
                    | "margin"
                    | "word-spacing"
                    | "text-decoration"
                    | "vertical-align"
                    | "text-orientation"
                    | "list-style-type"
                    | "break-before"
                    | "break-after"
                    | "break-inside"
                    | "page-break-before"
                    | "page-break-after"
                    | "page-break-inside"
                    | "padding"
                    | "padding-top"
                    | "padding-bottom"
                    | "padding-left"
                    | "padding-right"
                    | "margin-left"
                    | "margin-right"
                    | "border"
                    | "border-top"
                    | "border-left"
                    | "border-bottom"
                    | "border-right"
                    | "border-radius"
                    | "border-style"
                    | "border-width"
                    | "border-left-width"
                    | "border-right-width"
                    | "border-top-width"
                    | "border-bottom-width"
                    | "border-left-style"
                    | "border-right-style"
                    | "border-top-style"
                    | "border-bottom-style"
                    | "margin-top"
                    | "margin-bottom"
                    | "position"
                    | "top"
                    | "left"
                    | "width"
                    | "height"
                    | "src"
            ) {
                return Err(v.new_custom_error(()));
            }
            if name == "src" && face {
                // Keep only package URLs. local() is never resolved against
                // system fonts. A malformed descriptor invalidates the list.
                let mut urls = Vec::new();
                let mut count = 0;
                v.parse_comma_separated(|source| {
                    count += 1;
                    if count > 8 {
                        return Err(source.new_custom_error(()));
                    }
                    if source
                        .try_parse(|s| s.expect_function_matching("local"))
                        .is_ok()
                    {
                        source.parse_nested_block(|local| {
                            local.expect_ident_or_string()?;
                            Ok(())
                        })?;
                    } else {
                        let url = source.expect_url()?;
                        if url.len() <= 512 && !url.contains([':', '\n', '\r', '\\']) {
                            urls.push(url.to_string());
                        }
                        if source
                            .try_parse(|s| s.expect_function_matching("format"))
                            .is_ok()
                        {
                            source.parse_nested_block(|f| {
                                f.expect_ident_or_string()?;
                                Ok(())
                            })?;
                        }
                    }
                    Ok(())
                })?;
                if !urls.is_empty() {
                    fields.insert(name, urls.join("\n"));
                }
                return Ok(());
            }
            let mut value = String::new();
            while let Ok(t) = v.next() {
                let part = match t {
                    Token::Ident(s) | Token::QuotedString(s) => s.to_ascii_lowercase().to_string(),
                    Token::Comma if name == "font-family" => ",".into(),
                    Token::Number { value, .. } => value.to_string(),
                    Token::Percentage { unit_value, .. } => {
                        format!("{:.4}%", f64::from(*unit_value) * 100.)
                    }
                    Token::Hash(_) | Token::IDHash(_) if name.starts_with("border") => continue,
                    Token::Function(_) if name.starts_with("border") => {
                        v.parse_nested_block(|p| {
                            while p.next().is_ok() {}
                            Ok(())
                        })?;
                        continue;
                    }
                    Token::Dimension { value, unit, .. } => {
                        format!("{value}{}", unit.to_ascii_lowercase())
                    }
                    _ => return Err(v.new_custom_error(())),
                };
                if !value.is_empty() {
                    value.push(' ')
                }
                value.push_str(&part);
                if value.len() > 512 {
                    return Err(v.new_custom_error(()));
                }
            }
            if !value.is_empty() {
                boxes::expand(&mut fields, name, value);
            }
            Ok(())
        });
    }
    fields
}
#[derive(Default)]
pub(super) struct Sheet {
    rules: Vec<(Selector, std::rc::Rc<Fields>)>,
    faces: HashMap<String, Vec<(u64, bool, String)>>,
    work: usize,
    face_count: usize,
}
impl Sheet {
    fn parse(&mut self, css: &str, mut resolve: impl FnMut(&str) -> Option<String>) {
        let mut input = ParserInput::new(css);
        let mut parser = Parser::new(&mut input);
        while !parser.is_exhausted() && self.rules.len() < 2048 {
            let start = parser.position();
            let prelude: Result<_, ParseError<'_, ()>> = parser.parse_until_before(
                Delimiter::CurlyBracketBlock | Delimiter::Semicolon,
                |p| {
                    while p.next().is_ok() {}
                    Ok(p.slice_from(start))
                },
            );
            if !matches!(parser.next(), Ok(Token::CurlyBracketBlock)) {
                continue;
            }
            let Ok(head) = prelude else { continue };
            let face = head.trim().eq_ignore_ascii_case("@font-face");
            if head.len() > 2048 || (!face && head.trim_start().starts_with('@')) {
                continue;
            }
            let Ok(fields) = parser.parse_nested_block::<_, _, ()>(|p| Ok(declarations(p, face)))
            else {
                continue;
            };
            if face && self.face_count < 128 {
                if let (Some(family), Some(src)) = (fields.get("font-family"), fields.get("src"))
                    && let Some(id) = src.lines().find_map(&mut resolve)
                {
                    self.face_count += 1;
                    self.faces
                        .entry(family.trim().to_lowercase())
                        .or_default()
                        .push((
                            weight(fields.get("font-weight").map(String::as_str)).unwrap_or(400),
                            fields.get("font-style").is_some_and(|v| v == "italic"),
                            id,
                        ));
                }
            } else {
                let fields = std::rc::Rc::new(fields);
                for sel in head
                    .split(',')
                    .filter_map(Selector::parse)
                    .take(2048 - self.rules.len())
                {
                    self.rules.push((sel, fields.clone()));
                }
            }
        }
    }
    pub fn load<'a>(
        root: Node,
        key: &str,
        entries: &Entries<'a>,
        z: &mut ZipArchive<&mut File>,
        fonts: &mut Fonts<'a>,
        sheets: &std::collections::HashSet<&str>,
        budget: &mut usize,
    ) -> Self {
        let mut sheet = Self::default();
        let mut left = 2 << 20;
        for n in root
            .descendants()
            .filter(|n| n.has_tag_name("style") || n.has_tag_name("link"))
            .take(32)
        {
            let (base, css) = if n.has_tag_name("style") {
                (
                    key,
                    std::borrow::Cow::Borrowed(n.text().unwrap_or_default()),
                )
            } else {
                if !n
                    .attribute("rel")
                    .is_some_and(|s| s.eq_ignore_ascii_case("stylesheet"))
                {
                    continue;
                }
                let Some(path) = n
                    .attribute("href")
                    .filter(|s| !s.contains(':'))
                    .and_then(|s| entries.resolve(key, s))
                    .filter(|p| sheets.contains(*p))
                else {
                    continue;
                };
                if z.by_name(path)
                    .map_or(true, |f| f.size() as usize > left.min(*budget))
                {
                    continue;
                }
                let Ok(bytes) = read(z, path) else { continue };
                (
                    path,
                    std::borrow::Cow::Owned(decode_markup(&bytes).into_owned()),
                )
            };
            if css.len() > left.min(*budget) {
                continue;
            }
            left -= css.len();
            *budget -= css.len();
            sheet.parse(&css, |src| fonts.resolve(z, entries, base, src));
        }
        sheet.rules.sort_by_key(|(sel, _)| sel.1);
        sheet
    }
    pub fn compute(&mut self, node: Node, parent: &V) -> Option<V> {
        self.work += self.rules.len() + 1;
        if self.work > 8_000_000 || node.attribute("class").is_some_and(|s| s.len() > 1024) {
            return None;
        }
        let mut fields = Fields::new();
        for (sel, map) in &self.rules {
            if sel.matches(node) {
                self.work += map.len();
                fields.extend(map.iter().map(|(k, v)| (k.clone(), v.clone())))
            }
        }
        if let Some(css) = node.attribute("style").filter(|s| s.len() <= 4096) {
            fields.extend(declarations(
                &mut Parser::new(&mut ParserInput::new(css)),
                false,
            ));
        }
        let get = |k: &str| fields.get(k).map(String::as_str);
        let mut style = parent.clone();
        // Dimensions are stored only on the owning box. Inherit text, never geometry.
        let inherited = style.as_object_mut()?;
        inherited.remove("_box");
        inherited.retain(|k, _| {
            !["margin", "padding", "border", "break"]
                .iter()
                .any(|v| k.starts_with(v))
                && k != "blockSpacing"
        });
        if let Some(role) = role(node) {
            style["semanticRole"] = json!(role);
            if role == "heading"
                && let Some(level) = heading_level(node)
            {
                style["headingLevel"] = json!(level);
            }
            if role == "list_item" {
                style["listDepth"] = json!(
                    node.ancestors()
                        .filter(|a| matches!(a.tag_name().name(), "ol" | "ul"))
                        .count()
                        .saturating_sub(1)
                        .min(8)
                );
                if let Some(ordinal) = list_ordinal(node) {
                    style["listOrdinal"] = json!(ordinal);
                }
            }
            if matches!(node.tag_name().name(), "td" | "th") {
                style["tableHeader"] = json!(node.has_tag_name("th"));
                style["tableCol"] = json!(
                    node.prev_siblings()
                        .skip(1)
                        .filter(|n| matches!(n.tag_name().name(), "th" | "td"))
                        .take(128)
                        .count()
                );
                if let Some(row) = node.ancestors().find(|n| n.has_tag_name("tr")) {
                    style["tableRow"] = json!(
                        row.prev_siblings()
                            .skip(1)
                            .filter(|n| n.has_tag_name("tr"))
                            .take(10000)
                            .count()
                    );
                }
            }
            if role == "verse" || role == "code" {
                style["whiteSpace"] = json!("pre-wrap")
            }
        }
        if matches!(node.tag_name().name(), "b" | "strong") {
            style["fontWeight"] = json!(600)
        }
        if matches!(node.tag_name().name(), "em" | "i") {
            style["fontStyle"] = json!("italic")
        }
        if let Some(n) = weight(get("font-weight")) {
            style["fontWeight"] = json!(n)
        }
        for (name, key, allowed) in [
            ("font-style", "fontStyle", "normal italic"),
            (
                "text-align",
                "textAlign",
                "left right center justify start end",
            ),
            (
                "-webkit-writing-mode",
                "writingMode",
                "horizontal-tb vertical-rl",
            ),
            ("writing-mode", "writingMode", "horizontal-tb vertical-rl"),
            (
                "-epub-writing-mode",
                "writingMode",
                "horizontal-tb vertical-rl",
            ),
            ("white-space", "whiteSpace", "normal pre-wrap pre-line pre"),
            (
                "text-decoration",
                "textDecoration",
                "none underline line-through",
            ),
            (
                "vertical-align",
                "verticalAlign",
                "baseline super sub middle top bottom",
            ),
            (
                "text-orientation",
                "textOrientation",
                "mixed upright sideways",
            ),
            (
                "list-style-type",
                "listStyleType",
                "none disc circle square decimal lower-alpha upper-alpha lower-roman upper-roman cjk-ideographic",
            ),
            ("ruby-position", "ruby", "over under"),
        ] {
            if let Some(v) = get(name).filter(|v| allowed.split(' ').any(|s| s == *v)) {
                style[key] = json!(v)
            }
        }
        if let Some(v) = get("text-emphasis-style")
            .or_else(|| get("text-emphasis"))
            .or_else(|| get("-webkit-text-emphasis"))
            .and_then(|s| {
                s.split_whitespace()
                    .find(|v| matches!(*v, "none" | "dot" | "circle" | "sesame"))
            })
        {
            style["emphasis"] = json!(v)
        }
        boxes::apply(&fields, parent, &mut style);
        if let Some(family) =
            get("font-family").or_else(|| node.attribute("face").filter(|f| f.len() <= 512))
        {
            style["_family"] = json!(family.to_lowercase());
            style["fallbackFamily"] = json!(fallback(family));
        }
        if let Some(family) = style["_family"].as_str() {
            let w = style["fontWeight"].as_u64().unwrap_or(400);
            let italic = style["fontStyle"] == "italic";
            let face = family
                .split(',')
                .find_map(|f| self.faces.get(f.trim()))
                .and_then(|list| {
                    list.iter()
                        .min_by_key(|(weight, i, _)| (*i != italic, weight.abs_diff(w)))
                });
            if let Some((_, _, id)) = face {
                style["fontRef"] = json!(id)
            } else {
                style.as_object_mut()?.remove("fontRef");
            }
        }
        if get("position") == Some("absolute") {
            let px = |k| {
                get(k)
                    .and_then(|v| v.strip_suffix("px").or_else(|| (v == "0").then_some(v)))
                    .and_then(|v| v.parse::<u32>().ok())
                    .filter(|v| *v <= 8192)
            };
            if let (Some(x), Some(y)) = (px("left"), px("top")) {
                style["_box"] = json!({"x":x,"y":y,"width":px("width"),"height":px("height")});
            }
        }
        Some(style)
    }
}
fn weight(value: Option<&str>) -> Option<u64> {
    match value? {
        "bold" | "bolder" => Some(700),
        "normal" => Some(400),
        s => Some(s.parse::<u64>().ok()?.clamp(300, 700)),
    }
}
fn length(raw: &str) -> Option<f64> {
    let (num, scale) = if let Some(n) = raw.strip_suffix("px") {
        (n, 16.)
    } else if let Some(n) = raw.strip_suffix("pt") {
        (n, 12.)
    } else {
        (
            raw.strip_suffix("rem")
                .or_else(|| raw.strip_suffix("em"))
                .unwrap_or(raw),
            1.,
        )
    };
    let v = num.parse::<f64>().ok()? / scale;
    v.is_finite().then_some(v)
}
fn fallback(name: &str) -> &'static str {
    for family in name.to_lowercase().split(',') {
        for (kind, words) in [
            ("monospace", "mono courier console"),
            ("fangsong", "仿宋 fangsong fang-song"),
            ("kaiti", "kai 楷"),
            ("cursive", "cursive script"),
            ("sans-serif", "sans 黑 gothic arial hei 雅黑"),
            ("serif", "serif 明 宋 song mincho times"),
        ] {
            if words.split_whitespace().any(|w| family.contains(w)) {
                return kind;
            }
        }
    }
    "serif"
}
pub(super) fn heading_level(n: Node) -> Option<u8> {
    n.tag_name()
        .name()
        .strip_prefix('h')?
        .parse()
        .ok()
        .filter(|v| (1..=6).contains(v))
}
pub(super) fn list_ordinal(n: Node) -> Option<usize> {
    let list = n.parent_element().filter(|n| n.has_tag_name("ol"))?;
    for (delta, item) in n
        .prev_siblings()
        .filter(|n| n.has_tag_name("li"))
        .take(10001)
        .enumerate()
    {
        if let Some(v) = item
            .attribute("value")
            .and_then(|v| v.parse::<usize>().ok())
        {
            return Some(v.saturating_add(delta).min(10000));
        }
    }
    let start = list
        .attribute("start")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1);
    Some(
        start
            .saturating_add(
                n.prev_siblings()
                    .skip(1)
                    .filter(|v| v.has_tag_name("li"))
                    .take(10000)
                    .count(),
            )
            .min(10000),
    )
}
pub(super) fn role(n: Node) -> Option<&'static str> {
    match n.tag_name().name() {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => return Some("heading"),
        "blockquote" => return Some("quote"),
        "pre" | "code" => return Some("code"),
        "li" => return Some("list_item"),
        "table" | "td" | "th" => return Some("table"),
        "figcaption" | "caption" => return Some("caption"),
        "hr" => return Some("separator"),
        "ruby" | "rb" => return Some("ruby"),
        "sup" => return Some("sup"),
        "sub" => return Some("sub"),
        "p" | "div" | "section" | "article" | "body" | "address" | "aside" | "nav" | "header"
        | "footer" | "main" | "figure" | "ol" | "ul" => {}
        _ => return None,
    }
    [
        n.attribute(("http://www.idpf.org/2007/ops", "type")),
        n.attribute("role"),
        n.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_whitespace)
    .find_map(|s| {
        Some(match s.to_ascii_lowercase().trim_start_matches("doc-") {
            "heading" | "title" => "heading",
            "subtitle" => "subtitle",
            "blockquote" | "quote" => "quote",
            "poem" | "verse" | "poetry" => "verse",
            "stanza" => "stanza",
            "letter" | "correspondence" | "epistle" => "letter",
            "epigraph" => "epigraph",
            "dedication" => "dedication",
            "attribution" => "attribution",
            "byline" => "byline",
            "signature" | "signed" => "signature",
            "date" | "dateline" => "date",
            "salutation" => "salutation",
            "closing" => "closing",
            "monologue" | "soliloquy" => "monologue",
            "caption" | "pic-note" => "caption",
            "copyright" | "copyright-page" => "copyright",
            "titlepage" | "title-page" | "title_page" => "title_page",
            "toc" | "contents" | "mulu" | "page-list" | "landmarks" => "toc",
            "footnote" | "footnotes" | "endnote" | "endnotes" | "notes" => "footnote",
            "separator" => "separator",
            "code" => "code",
            _ => return None,
        })
    })
}
