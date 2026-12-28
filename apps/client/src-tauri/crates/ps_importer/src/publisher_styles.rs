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

type Fields = HashMap<String, String>;
#[derive(Default)]
struct Compound {
    tag: String,
    id: String,
    classes: Vec<String>,
    direct: bool,
}
impl Compound {
    fn matches(&self, n: Node) -> bool {
        (self.tag.is_empty() || n.tag_name().name().eq_ignore_ascii_case(&self.tag))
            && (self.id.is_empty() || n.attribute("id") == Some(&self.id))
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
        for word in s.replace('>', " > ").split_ascii_whitespace() {
            if word == ">" {
                direct = true;
                continue;
            }
            if parts.len() >= 6 {
                return None;
            }
            let mut part = Compound {
                direct,
                ..Default::default()
            };
            direct = false;
            let mut rest = word;
            while !rest.is_empty() {
                if rest == "*" {
                    break;
                }
                let prefix = rest.as_bytes()[0];
                if matches!(prefix, b'.' | b'#') {
                    rest = &rest[1..]
                }
                let end = rest.find(['.', '#']).unwrap_or(rest.len());
                let name = &rest[..end];
                if name.is_empty()
                    || !name
                        .chars()
                        .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
                {
                    return None;
                }
                match prefix {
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
        (!parts.is_empty() && !direct).then_some(Self(parts, score))
    }
    fn matches(&self, mut node: Node) -> bool {
        let mut parts = self.0.iter().rev();
        let mut next = parts.next().unwrap();
        if !next.matches(node) {
            return false;
        }
        for part in parts {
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
                    Token::Percentage { unit_value, .. } => format!("{unit_value}em"),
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
                fields.insert(name, value);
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
        inherited.remove("blockSpacing");
        if let Some(role) = role(node) {
            style["semanticRole"] = json!(role);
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
            ("text-align", "textAlign", "left right center justify"),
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
            ("white-space", "whiteSpace", "normal pre-wrap pre-line"),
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
        for (name, key, min, max) in [
            ("font-size", "relativeFontSize", 0.5, 3.),
            ("line-height", "relativeLineHeight", 1., 3.),
            ("letter-spacing", "letterSpacing", -0.05, 0.3),
            ("text-indent", "textIndent", -4., 4.),
        ] {
            if let Some(raw) = get(name)
                && let Some(mut n) = length(raw)
            {
                if key == "relativeFontSize" && raw.ends_with("em") && !raw.ends_with("rem") {
                    n *= parent[key].as_f64().unwrap_or(1.)
                }
                style[key] = json!(n.clamp(min, max))
            }
        }
        let margin = get("margin")
            .map(|s| s.split_whitespace().collect::<Vec<_>>())
            .unwrap_or_default();
        let before = get("margin-top")
            .or_else(|| margin.first().copied())
            .and_then(length);
        let after = get("margin-bottom")
            .or_else(|| margin.get(2).or_else(|| margin.first()).copied())
            .and_then(length);
        if before.is_some() || after.is_some() {
            style["blockSpacing"] = json!({"before":before.unwrap_or(0.).clamp(0.,4.),"after":after.unwrap_or(0.).clamp(0.,4.)});
        }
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
            ("cursive", "cursive script kai 楷 仿宋 fangsong"),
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
fn role(n: Node) -> Option<&'static str> {
    for word in n
        .attributes()
        .filter(|a| matches!(a.name(), "type" | "class" | "role"))
        .flat_map(|a| a.value().split_whitespace())
        .chain([n.tag_name().name()])
    {
        match word.to_lowercase().as_str() {
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "heading" | "title" => {
                return Some("heading");
            }
            "blockquote" | "quote" | "q" => return Some("quote"),
            "poem" | "poetry" | "verse" | "stanza" => return Some("verse"),
            "letter" | "correspondence" | "epistle" => return Some("letter"),
            "epigraph" | "dedication" => return Some("epigraph"),
            "monologue" | "soliloquy" => return Some("monologue"),
            "code" | "pre" => return Some("code"),
            "table" => return Some("table"),
            "sup" => return Some("sup"),
            "sub" => return Some("sub"),
            "ruby" => return Some("ruby"),
            _ => {}
        }
    }
    None
}
