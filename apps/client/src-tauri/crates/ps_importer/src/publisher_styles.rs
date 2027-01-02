//! A small CSS subset. cssparser owns tokenization, escapes, block boundaries
//! and error recovery. Only normalized scalar values leave this module.
use super::*;
use crate::{
    archive::{Entries, decode_markup, read},
    images::DisplayHint,
    publisher_fonts::{self, Fonts},
};
use cssparser::{Delimiter, ParseError, Parser, ParserInput, Token};
use roxmltree::Node;
use serde_json::{Value as V, json};
use std::collections::HashMap;
use zip::ZipArchive;

mod boxes;
// Side names can alias one another only after the element's writing mode
// and direction are known. Retain winning declaration order across rules,
// shorthand expansion and inline overrides, while keeping scalar lookups cheap.
#[derive(Clone, Default)]
struct Fields {
    values: HashMap<String, String>,
    sides: Vec<String>,
}

impl std::ops::Deref for Fields {
    type Target = HashMap<String, String>;

    fn deref(&self) -> &Self::Target {
        &self.values
    }
}

impl Fields {
    fn new() -> Self {
        Self::default()
    }

    fn insert(&mut self, key: String, value: String) {
        if key.starts_with("margin-") || key.starts_with("padding-") || key.starts_with("border-") {
            self.sides.retain(|k| k != &key);
            self.sides.push(key.clone());
        }
        self.values.insert(key, value);
    }

    fn merge_order(&mut self, other: &Fields) {
        if !other.sides.is_empty() {
            self.sides.retain(|k| !other.contains_key(k));
            self.sides.extend(other.sides.iter().cloned());
        }
    }

    fn extend(&mut self, other: Fields) {
        self.merge_order(&other);
        self.values.extend(other.values);
    }

    fn cascade(&mut self, other: &Fields) {
        self.merge_order(other);
        self.values
            .extend(other.iter().map(|(k, v)| (k.clone(), v.clone())));
    }

    // boxes::apply resolves logical sides. Discard a logical declaration
    // only when a later physical declaration targets that very same side.
    fn prune_overridden_sides(&mut self, style: &V) {
        if self.sides.len() < 2 {
            return;
        }
        let mut physical = if style["writingMode"] == "vertical-rl" {
            ["right", "bottom", "left", "top"]
        } else {
            ["top", "right", "bottom", "left"]
        };
        let rtl = match self.get("direction").map(String::as_str) {
            Some("rtl") => true,
            Some("ltr") => false,
            _ => style["_direction"] == "rtl",
        };
        if rtl {
            physical.swap(1, 3);
        }
        for (i, name) in self.sides.iter().enumerate() {
            for (logical, side) in ["block-start", "inline-end", "block-end", "inline-start"]
                .into_iter()
                .zip(physical)
            {
                if name.contains(logical) {
                    let alias = name.replace(logical, side);
                    if self.sides[i + 1..].contains(&alias) {
                        self.values.remove(name);
                    }
                    break;
                }
            }
        }
    }
}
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
            let name = match name.as_str() {
                "font-variant" => "font-variant-caps".into(),
                "background" => "background-color".into(),
                "drop-cap-lines" | "-webkit-initial-letter" => "initial-letter".into(),
                "text-decoration-line" => "text-decoration".into(),
                "-webkit-writing-mode" | "-epub-writing-mode" => "writing-mode".into(),
                "-webkit-margin-start" => "margin-inline-start".into(),
                "-webkit-margin-end" => "margin-inline-end".into(),
                _ => name,
            };
            // Keep punctuation only where the dedicated descriptor and palette
            // validators need it. Never send these strings to the renderer.
            if matches!(name.as_str(), "background-color" | "color")
                || face && matches!(name.as_str(), "font-stretch" | "unicode-range")
            {
                let start = v.position();
                while v.next().is_ok() {}
                let raw = v.slice_from(start).trim();
                if !raw.is_empty()
                    && raw.len() <= 1024
                    && raw.is_ascii()
                    && !raw.contains(['!', ';', '{', '}', '\\'])
                {
                    fields.insert(name, raw.to_ascii_lowercase());
                }
                return Ok(());
            }
            let logical = name
                .strip_prefix("margin-")
                .or_else(|| name.strip_prefix("padding-"))
                .or_else(|| name.strip_prefix("border-"))
                .is_some_and(|suffix| {
                    let side = if name.starts_with("border-") {
                        suffix
                            .strip_suffix("-width")
                            .or_else(|| suffix.strip_suffix("-style"))
                            .unwrap_or(suffix)
                    } else {
                        suffix
                    };
                    matches!(
                        side,
                        "inline"
                            | "block"
                            | "inline-start"
                            | "inline-end"
                            | "block-start"
                            | "block-end"
                    )
                });
            if name == "src" && !face
                || !logical
                    && !matches!(
                        name.as_str(),
                        "font-family"
                            | "font-variant-caps"
                            | "initial-letter"
                            | "drop-cap-chars"
                            | "direction"
                            | "display"
                            | "max-width"
                            | "max-height"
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
                    )
            {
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
                    Token::Ident(s) => s.to_ascii_lowercase().to_string(),
                    Token::QuotedString(s) if name == "font-family" => {
                        s.to_ascii_lowercase().to_string()
                    }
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
    // The standalone loader shares the manifest's validated descriptor format.
    descriptors: std::collections::BTreeMap<String, V>,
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
            if face {
                if self.face_count >= publisher_fonts::MAX_FONTS {
                    continue;
                }
                let (Some(family), Some(src)) = (fields.get("font-family"), fields.get("src"))
                else {
                    continue;
                };
                let Some(id) = src.lines().find_map(&mut resolve) else {
                    continue;
                };
                let descriptor = publisher_fonts::descriptors(&fields);
                let (lo, _) = face_range(&descriptor, 400);
                let italic = matches!(descriptor["style"].as_str(), Some("italic" | "oblique"));
                if descriptor != json!({}) {
                    self.descriptors.entry(id.clone()).or_insert(descriptor);
                }
                self.faces
                    .entry(family.trim().to_lowercase())
                    .or_default()
                    .push((lo, italic, id));
                self.face_count += 1;
            } else if !fields.is_empty() {
                let fields = std::rc::Rc::new(fields);
                for part in head.split(',').map(str::trim) {
                    if self.rules.len() >= 2048 {
                        break;
                    }
                    if let Some(base) = part
                        .strip_suffix("::first-letter")
                        .or_else(|| part.strip_suffix(":first-letter"))
                    {
                        // Do not apply first-letter font size or paint to the paragraph.
                        let Some(mut selector) =
                            Selector::parse(if base.is_empty() { "*" } else { base })
                        else {
                            continue;
                        };
                        if fields.contains_key("initial-letter") {
                            let mut cap = Fields::new();
                            for name in ["initial-letter", "drop-cap-chars"] {
                                if let Some(value) = fields.get(name) {
                                    cap.insert(name.into(), value.clone());
                                }
                            }
                            selector.1 += 1;
                            self.rules.push((selector, std::rc::Rc::new(cap)));
                        }
                    } else if let Some(selector) = Selector::parse(part) {
                        self.rules.push((selector, fields.clone()));
                    }
                }
            }
        }
        // Stable sorting also preserves source order across successive sheets.
        self.rules.sort_by_key(|(sel, _)| sel.1);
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
        for (id, descriptor) in &sheet.descriptors {
            fonts
                .descriptors
                .entry(id.clone())
                .or_insert_with(|| descriptor.clone());
        }
        sheet
    }
    /// Match the same cascade used by the publisher layout. The classifier
    /// applies maxima, reads HTML attributes and determines the surrounding
    /// link/figure context. Breaks stay in the style sidecar.
    #[allow(dead_code)]
    pub fn image_hint(&mut self, node: Node) -> DisplayHint {
        if !matches!(node.tag_name().name(), "img" | "image" | "svg") {
            return DisplayHint::default();
        }
        self.compute(node, &json!({}))
            .map(|style| display_hint(&style))
            .unwrap_or_default()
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
                fields.cascade(map);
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
            !["margin", "padding", "border", "break", "image"]
                .iter()
                .any(|v| k.starts_with(v))
                && !matches!(k.as_str(), "blockSpacing" | "verticalAlign")
        });
        if let Some(dir @ ("rtl" | "ltr")) = node.attribute("dir") {
            style["_direction"] = json!(dir);
        }
        let local_role = role(node);
        if let Some(role) = local_role {
            style["semanticRole"] = json!(role);
            if role == "small_caps" {
                style["fontVariantCaps"] = json!("small-caps");
            }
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
        if get("font-style") == Some("oblique") {
            style["fontStyle"] = json!("italic");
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
            ("writing-mode", "writingMode", "horizontal-tb vertical-rl"),
            (
                "white-space",
                "whiteSpace",
                "normal pre-wrap pre-line pre nowrap",
            ),
            (
                "text-decoration",
                "textDecoration",
                "none underline line-through overline",
            ),
            (
                "vertical-align",
                "verticalAlign",
                "baseline super sub middle top bottom text-top text-bottom",
            ),
            (
                "text-orientation",
                "textOrientation",
                "mixed upright sideways",
            ),
            (
                "list-style-type",
                "listStyleType",
                "none disc circle square decimal decimal-leading-zero lower-alpha upper-alpha lower-roman upper-roman lower-latin upper-latin lower-greek cjk-ideographic cjk-decimal hiragana katakana",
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
        if get("white-space") == Some("break-spaces") {
            style["whiteSpace"] = json!("pre-wrap");
        }
        for (name, key) in [
            ("word-spacing", "wordSpacing"),
            ("letter-spacing", "letterSpacing"),
        ] {
            if get(name) == Some("normal") {
                style[key] = json!(0.);
            }
        }
        fields.prune_overridden_sides(&style);
        boxes::apply(&fields, parent, &mut style);
        let get = |k: &str| fields.get(k).map(String::as_str);
        if !matches!(node.tag_name().name(), "img" | "image" | "svg") {
            style
                .as_object_mut()?
                .retain(|k, _| !k.starts_with("image"));
        }
        if local_role == Some("drop_cap") {
            if style["dropCapLines"].is_null() {
                style["dropCapLines"] = json!(2);
            }
            if style["dropCapChars"].is_null() {
                style["dropCapChars"] = json!(1);
            }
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
                    list.iter().min_by_key(|(weight, slant, id)| {
                        let (lo, hi) = self
                            .descriptors
                            .get(id)
                            .map(|d| face_range(d, *weight))
                            .unwrap_or((*weight, *weight));
                        (
                            *slant != italic,
                            lo.saturating_sub(w).max(w.saturating_sub(hi)),
                        )
                    })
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
/// Reuse an already computed image style without charging the selector budget twice.
#[allow(dead_code)]
pub(super) fn display_hint(style: &V) -> DisplayHint {
    let number = |key: &str| {
        style[key]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0. && *n <= 64.)
            .map(|n| n as f32)
    };
    DisplayHint {
        display: style["imageDisplay"]
            .as_str()
            .filter(|v| matches!(*v, "inline" | "inline-block" | "block" | "none"))
            .map(str::to_owned),
        width_em: number("imageWidthEm"),
        height_em: number("imageHeightEm"),
        max_width_em: number("imageMaxWidthEm"),
        max_height_em: number("imageMaxHeightEm"),
        vertical_align: style["imageVerticalAlign"]
            .as_str()
            .filter(|v| {
                matches!(
                    *v,
                    "baseline"
                        | "super"
                        | "sub"
                        | "middle"
                        | "top"
                        | "bottom"
                        | "text-top"
                        | "text-bottom"
                )
            })
            .map(str::to_owned),
        ..DisplayHint::default()
    }
}

fn face_range(descriptor: &V, default: u64) -> (u64, u64) {
    let mut parts = descriptor["weight"]
        .as_str()
        .unwrap_or_default()
        .split_ascii_whitespace();
    let lo = parts.next().and_then(|s| s.parse().ok()).unwrap_or(default);
    let hi = parts.next().and_then(|s| s.parse().ok()).unwrap_or(lo);
    (lo, hi)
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
// Match entire converter tokens. In particular, an index reference or a
// noteref link must never turn its surrounding text into an index or a note.
fn named_role(token: &str) -> Option<&'static str> {
    if token.len() > 64 {
        return None;
    }
    let name = token.to_ascii_lowercase().replace('_', "-");
    let name = name.strip_prefix("doc-").unwrap_or(&name);
    // InDesign and other converters number paragraph styles (verse2, index-1).
    let base = name
        .trim_end_matches(|c: char| c.is_ascii_digit())
        .trim_end_matches('-');
    Some(match base {
        "heading" | "title" => "heading",
        "subtitle" => "subtitle",
        "blockquote" | "block-quote" | "quote" | "quotation" | "blockquotation" => "quote",
        "poem" | "verse" | "poetry" | "poem-line" | "poemline" | "poetry-line" | "verse-line"
        | "verseline" | "poem-body" | "poem-text" | "poemtext" => "verse",
        "stanza" | "poem-stanza" | "verse-stanza" | "strophe" => "stanza",
        "letter" | "correspondence" | "epistle" | "letter-body" | "letterbody" | "letter-text"
        | "lettertext" => "letter",
        "epigraph" | "epig" | "epigraph-text" | "epigraphtext" | "epigraph-quote"
        | "epigraphquote" | "epigraph-body" | "epigram" | "motto" => "epigraph",
        "dedication" | "dedicate" | "dedication-page" | "dedication-text" | "dedicationtext"
        | "ded" => "dedication",
        "attribution"
        | "attrib"
        | "attr"
        | "cite"
        | "citation"
        | "credit"
        | "source"
        | "quote-author"
        | "quoteauthor"
        | "quote-source"
        | "quotesource"
        | "quote-attribution"
        | "epigraph-author"
        | "epigraphauthor"
        | "epigraph-source"
        | "epigraphsource"
        | "epigraph-attribution"
        | "epigraph-cite"
        | "poem-author"
        | "poetauthor" => "attribution",
        "byline" | "author" | "author-name" | "authorname" | "book-author" => "byline",
        "signature" | "signed" | "sign" | "sig" | "letter-signature" | "lettersignature"
        | "letter-sign" | "letter-signed" => "signature",
        "date" | "dateline" | "date-line" | "letter-date" | "letterdate" => "date",
        "salutation" | "salute" | "greeting" | "letter-salutation" | "lettersalutation"
        | "letter-opening" => "salutation",
        "closing" | "valediction" | "signoff" | "sign-off" | "letter-closing" | "letterclosing"
        | "letter-close" => "closing",
        "monologue" | "soliloquy" => "monologue",
        "dialogue" | "dialog" | "speech" | "dialogue-group" | "dialogue-line" | "dialogue-text"
        | "dialog-text" | "dialogueline" | "conversation" => "dialogue",
        "caption"
        | "pic-note"
        | "figcaption"
        | "fig-caption"
        | "figure-caption"
        | "figurecaption"
        | "image-caption"
        | "imagecaption"
        | "photo-caption"
        | "table-caption"
        | "illustration-caption" => "caption",
        "copyright" | "copyright-page" => "copyright",
        "titlepage" | "title-page" => "title_page",
        "toc" | "contents" | "mulu" | "table-of-contents" | "toc-item" | "tocentry"
        | "toc-list" | "page-list" | "landmarks" => "toc",
        "footnote"
        | "footnotes"
        | "endnote"
        | "endnotes"
        | "note"
        | "notes"
        | "footnote-text"
        | "footnotetext"
        | "endnote-text"
        | "endnotetext"
        | "note-text"
        | "notetext"
        | "rearnote"
        | "rearnotes"
        | "fn"
        | "footnote-item"
        | "endnote-item"
        | "duokan-footnote-item" => "footnote",
        "index" | "book-index" | "back-index" | "subject-index" | "name-index" | "index-list"
        | "indexlist"
            if base == name =>
        {
            "index"
        }
        "index" | "index-entry" | "indexentry" | "index-item" | "indexitem" | "index-term"
        | "index-main" | "index-sub" | "index-level" | "idx" => "index_entry",
        "box" | "boxed" | "textbox" | "text-box" | "boxed-text" => "box",
        "callout" | "call-out" | "pull-quote" | "pullquote" | "notice" | "tip" | "warning" => {
            "callout"
        }
        "aside" | "sidebar" | "side-bar" | "marginalia" | "sidenote" | "complementary" => "aside",
        "glossary" | "glossary-entry" | "glossary-term" | "glossary-definition" => "glossary",
        "bibliography" | "biblio" | "bibliography-entry" | "biblioentry" => "bibliography",
        "drop-cap" | "dropcap" | "initial-letter" | "drop-initial" => "drop_cap",
        "small-caps" | "smallcaps" | "small-cap" | "smallcap" | "smcap" | "sc" => "small_caps",
        "separator" => "separator",
        "code" => "code",
        _ => return None,
    })
}

fn explicit_role(n: Node) -> Option<&'static str> {
    let mut fallback = None;
    for token in [
        n.attribute(("http://www.idpf.org/2007/ops", "type")),
        n.attribute("role"),
        n.attribute("class"),
    ]
    .into_iter()
    .flatten()
    .filter(|v| v.len() <= 1024)
    .flat_map(str::split_ascii_whitespace)
    {
        match named_role(token) {
            Some("quote" | "aside" | "box") if fallback.is_some() => {}
            Some(r @ ("quote" | "aside" | "box")) => fallback = Some(r),
            Some(r) => return Some(r),
            None => {}
        }
    }
    fallback
}

fn toc_title(n: Node) -> bool {
    if !matches!(
        n.tag_name().name(),
        "title" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "div"
    ) {
        return false;
    }
    let mut text = String::new();
    for (index, part) in n.descendants().enumerate() {
        if index >= 32 || part.has_tag_name("a") && part.has_attribute("href") {
            return false;
        }
        if part.is_text() {
            for c in part
                .text()
                .unwrap_or("")
                .chars()
                .filter(|c| !c.is_whitespace())
            {
                if text.len() >= 16 {
                    return false;
                }
                text.push(c);
            }
        }
    }
    matches!(
        text.to_ascii_lowercase().as_str(),
        "tableofcontents" | "contents" | "toc" | "目录" | "目錄" | "目次" | "总目录" | "總目錄"
    )
}

// A printed contents heading alone is insufficient. Require links and stop
// at the first prose outside those links, even in a frontmatter document.
pub(super) fn is_toc_region(n: Node) -> bool {
    if !n.is_element() {
        return false;
    }
    if crate::epub_notes::is_toc_container(n) {
        return true;
    }
    if !matches!(
        n.tag_name().name(),
        "body" | "section" | "article" | "main" | "nav" | "div" | "blockquote" | "p"
    ) {
        return false;
    }
    let title = n.first_element_child().filter(|a| toc_title(*a));
    if title.is_none()
        && !n.prev_sibling_element().is_some_and(toc_title)
        && !(n.has_tag_name("body")
            && n.document()
                .root_element()
                .first_element_child()
                .filter(|a| a.has_tag_name("head"))
                .and_then(|head| head.children().find(|a| a.has_tag_name("title")))
                .is_some_and(toc_title))
    {
        return false;
    }
    let mut linked = false;
    let mut skip = 0;
    for a in n.descendants() {
        if a.range().start < skip {
            continue;
        }
        if is_single_note_container(a) {
            return false;
        }
        if Some(a) == title || matches!(a.tag_name().name(), "script" | "style") {
            skip = a.range().end;
        } else if a.has_tag_name("a") && a.attribute("href").is_some_and(|h| !h.trim().is_empty()) {
            linked = true;
            skip = a.range().end;
        } else if a.is_text()
            && a.text().is_some_and(|s| {
                s.chars()
                    .any(|c| !c.is_whitespace() && !c.is_numeric() && !matches!(c, '.' | '·' | '…'))
            })
        {
            return false;
        }
    }
    linked
}

// A numbered destination can identify an aside, but never use the destination
// number as the label of a reference. A plural collection is not one item.
pub(crate) fn is_single_note_container(n: Node) -> bool {
    if !matches!(
        n.tag_name().name(),
        "aside" | "div" | "section" | "article" | "blockquote" | "li" | "dd"
    ) {
        return false;
    }
    let mut single = false;
    for token in [
        n.attribute(("http://www.idpf.org/2007/ops", "type")),
        n.attribute("role"),
    ]
    .into_iter()
    .flatten()
    .flat_map(str::split_ascii_whitespace)
    {
        match token.to_ascii_lowercase().trim_start_matches("doc-") {
            "footnote" | "endnote" | "rearnote" => single = true,
            "notes" | "footnotes" | "endnotes" | "rearnotes" | "toc" => return false,
            _ => {}
        }
    }
    if single {
        return true;
    }
    if !n.has_tag_name("aside") {
        return false;
    }
    let mut item = false;
    for token in n.attribute("class").unwrap_or("").split_ascii_whitespace() {
        match token.to_ascii_lowercase().as_str() {
            "notes" | "footnotes" | "endnotes" | "rearnotes" | "toc" => return false,
            _ => item |= named_role(token) == Some("footnote"),
        }
    }
    item || crate::epub_notes::identifier(n).is_some_and(|id| {
        let id = id.trim_start_matches(['_', '-']).to_ascii_lowercase();
        [
            "fn", "ftn", "edn", "note", "footnote", "endnote", "rearnote",
        ]
        .iter()
        .any(|prefix| {
            id.strip_prefix(prefix).is_some_and(|tail| {
                let digits = tail.trim_start_matches(['-', '_', ':', '.']);
                !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
            })
        })
    })
}

// Weak converter classes can wrap an entire chapter. They must not make
// unmarked paragraphs following an item inherit that item's footnote role.
fn mixed_note_wrapper(n: Node) -> bool {
    if !matches!(
        n.tag_name().name(),
        "body" | "main" | "article" | "div" | "section" | "aside"
    ) {
        return false;
    }
    let mut blocks = 0;
    let mut plain = false;
    for child in n.children().filter(Node::is_element) {
        if matches!(
            child.tag_name().name(),
            "p" | "div" | "aside" | "section" | "blockquote"
        ) {
            blocks += 1;
            plain |= !child.has_tag_name("aside")
                && explicit_role(child) != Some("footnote")
                && !is_single_note_container(child);
        }
    }
    plain && blocks > 1
}

pub(super) fn role(n: Node) -> Option<&'static str> {
    let tag = n.tag_name().name();
    match tag {
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => return Some("heading"),
        "pre" | "code" => return Some("code"),
        "table" | "td" | "th" => return Some("table"),
        "figcaption" | "caption" => return Some("caption"),
        "hr" => return Some("separator"),
        "ruby" | "rb" => return Some("ruby"),
        "sup" => return Some("sup"),
        "sub" => return Some("sub"),
        "span" | "i" | "b" | "em" | "strong" => {
            return explicit_role(n)
                .filter(|v| matches!(*v, "drop_cap" | "small_caps" | "attribution" | "signature"));
        }
        "p" | "div" | "section" | "article" | "body" | "address" | "aside" | "nav" | "header"
        | "footer" | "main" | "figure" | "ol" | "ul" | "dl" | "dt" | "dd" | "li" | "cite"
        | "blockquote" => {}
        _ => return None,
    }
    if is_toc_region(n) {
        return Some("toc");
    }
    let explicit = explicit_role(n);
    let single = is_single_note_container(n);
    if single || explicit == Some("footnote") {
        if (!single && mixed_note_wrapper(n))
            || n.descendants()
                .find(|a| matches!(a.tag_name().name(), "img" | "image"))
                .is_some_and(crate::images::is_cover_image)
        {
            return None;
        }
        return Some("footnote");
    }
    if let Some(r) = explicit {
        return Some(r);
    }
    match tag {
        "blockquote" => Some("quote"),
        "aside" => Some("aside"),
        "cite" => Some("attribution"),
        "li" | "dt" | "dd"
            if n.ancestors()
                .skip(1)
                .take(8)
                .any(|a| explicit_role(a) == Some("index")) =>
        {
            Some("index_entry")
        }
        "li" => Some("list_item"),
        "p" => {
            // A lone citation owns the line. Inline citations in prose do not.
            let mut content = n.children().filter(|c| {
                c.is_element() || c.is_text() && c.text().is_some_and(|t| !t.trim().is_empty())
            });
            (content.next()?.has_tag_name("cite") && content.next().is_none())
                .then_some("attribution")
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use roxmltree::Document;

    fn styled(markup: &str, css: &str) -> V {
        let doc = Document::parse(markup).unwrap();
        let mut sheet = Sheet::default();
        sheet.parse(css, |_| None);
        sheet.compute(doc.root_element(), &json!({})).unwrap()
    }

    #[test]
    fn structural_roles_outweigh_converter_wrappers() {
        for xml in [
            "<blockquote role='doc-toc'><p><a href='x'>章</a></p></blockquote>",
            "<div class='quote table-of-contents'><a href='x'>章</a></div>",
            "<section><h2>Table of Contents</h2><p><a href='a'>A</a> … 1</p></section>",
        ] {
            assert_eq!(styled(xml, "")["semanticRole"], "toc", "{xml}");
        }
        for xml in [
            "<blockquote><h2>Table of Contents</h2><p>正文</p></blockquote>",
            "<blockquote><p><a href='a'>A</a></p></blockquote>",
        ] {
            assert_eq!(styled(xml, "")["semanticRole"], "quote", "{xml}");
        }
        assert!(
            styled("<div class='note'><img src='cover.jpg'/></div>", "")["semanticRole"].is_null()
        );
        assert!(
            styled(
                "<div class='note'><p class='note'>A</p><p>B</p><p>C</p></div>",
                ""
            )["semanticRole"]
                .is_null()
        );
    }

    #[test]
    fn note_collections_and_unrelated_asides_are_not_single_items() {
        let doc = Document::parse(
            "<body><h1>目录</h1><section role='doc-endnote'><a href='#back'>1</a></section></body>",
        )
        .unwrap();
        assert_eq!(role(doc.root_element()), None);
        assert_eq!(
            role(doc.root_element().last_element_child().unwrap()),
            Some("footnote")
        );
        for (xml, expected) in [
            ("<aside id='fn-12'/>", true),
            ("<section role='doc-endnote'/>", true),
            (
                "<div xmlns:e='http://www.idpf.org/2007/ops' e:type='footnote'/>",
                true,
            ),
            ("<aside role='doc-endnotes'/>", false),
            ("<aside class='sidebar'/>", false),
            ("<aside id='fnref12'/>", false),
            ("<p class='note-text'/>", false),
        ] {
            let doc = Document::parse(xml).unwrap();
            assert_eq!(
                is_single_note_container(doc.root_element()),
                expected,
                "{xml}"
            );
        }
    }

    #[test]
    fn epigraph_beats_generic_quote_without_changing_plain_blockquotes() {
        for markup in [
            "<blockquote class='epigraph'/>",
            "<blockquote class='quote Epigraph_Text2'/>",
            "<blockquote role='doc-epigraph'/>",
            "<blockquote xmlns:e='http://www.idpf.org/2007/ops' e:type='epigraph'/>",
        ] {
            assert_eq!(styled(markup, "")["semanticRole"], "epigraph");
        }
        assert_eq!(styled("<blockquote/>", "")["semanticRole"], "quote");
    }

    #[test]
    fn standalone_citations_own_the_line_but_inline_citations_do_not() {
        for markup in ["<cite/>", "<p> <cite>Book</cite> </p>", "<p class='cite'/>"] {
            assert_eq!(styled(markup, "")["semanticRole"], "attribution");
        }
        assert_eq!(
            styled("<p class='letter_signature'/>", "")["semanticRole"],
            "signature"
        );
        assert!(styled("<p>See <cite>Book</cite></p>", "")["semanticRole"].is_null());
        assert!(styled("<p><cite>A</cite> and B</p>", "")["semanticRole"].is_null());
    }

    #[test]
    fn converter_roles_are_whole_tokens_and_keep_structural_semantics() {
        for (token, expected) in [
            ("dialogue-group", "dialogue"),
            ("index", "index"),
            ("index_entry", "index_entry"),
            ("index2", "index_entry"),
            ("box", "box"),
            ("callout", "callout"),
            ("sidebar", "aside"),
            ("doc-glossary", "glossary"),
            ("bibliography", "bibliography"),
            ("poem-line", "verse"),
            ("poem-stanza", "stanza"),
            ("letterbody", "letter"),
            ("greeting", "salutation"),
            ("sign-off", "closing"),
            ("letterdate", "date"),
            ("image-caption", "caption"),
            ("author-name", "byline"),
            ("note-text", "footnote"),
        ] {
            assert_eq!(named_role(token), Some(expected), "{token}");
        }
        for token in [
            "noteref",
            "note-icon",
            "index-reference",
            "page-reference",
            "glossref",
        ] {
            assert_eq!(named_role(token), None);
        }
        let doc = Document::parse("<section class='index'><ul><li/></ul></section>").unwrap();
        let item = doc.descendants().find(|n| n.has_tag_name("li")).unwrap();
        assert_eq!(role(item), Some("index_entry"));
        assert_eq!(
            styled("<aside role='doc-footnote'/>", "")["semanticRole"],
            "footnote"
        );
        assert_eq!(styled("<h6 class='title'/>", "")["headingLevel"], 6);
    }

    #[test]
    fn drop_cap_and_small_caps_are_scoped() {
        let p = styled(
            "<p class='lead'/>",
            ".lead::first-letter{initial-letter:3;drop-cap-chars:2;font-size:3em;background:red}
             .lead{font-variant-caps:small-caps}",
        );
        assert_eq!(p["dropCapLines"], 3);
        assert_eq!(p["dropCapChars"], 2);
        assert_eq!(p["fontVariantCaps"], "small-caps");
        assert!(p["relativeFontSize"].is_null() && p["backgroundColor"].is_null());
        for name in ["drop-cap", "drop_cap", "dropcap"] {
            let cap = styled(&format!("<span class='{name}'/>"), "");
            assert_eq!(cap["semanticRole"], "drop_cap");
            assert_eq!(cap["dropCapLines"], 2);
            assert_eq!(cap["dropCapChars"], 1);
        }
        let caps = styled(
            "<span class='small_caps'/>",
            "span{font-variant:all-small-caps}",
        );
        assert_eq!(caps["semanticRole"], "small_caps");
        assert_eq!(caps["fontVariantCaps"], "all-small-caps");
    }

    #[test]
    fn image_evidence_uses_ancestors_specificity_and_local_dimensions() {
        let doc = Document::parse(
            "<div id='chapter'><p class='line'><img class='icon' style='height:125%'/></p><img/></div>"
        ).unwrap();
        let mut sheet = Sheet::default();
        sheet.parse(
            "#chapter .line > img.icon { display:inline; width:0.8em; height:3em;
               max-width:90%;max-height:2em;vertical-align:text-bottom;
               page-break-before:always;break-after:column;break-inside:avoid-page }
             img.icon {display:block;width:4em} div{width:10em;display:block}",
            |_| None,
        );
        let root = doc.root_element();
        let icon = root.descendants().find(|n| n.has_tag_name("img")).unwrap();
        let hint = sheet.image_hint(icon);
        assert_eq!(hint.display.as_deref(), Some("inline"));
        assert_eq!(hint.width_em, Some(0.8));
        assert_eq!(hint.height_em, Some(1.25));
        assert_eq!(hint.max_width_em, Some(0.9));
        assert_eq!(hint.max_height_em, Some(2.));
        assert_eq!(hint.vertical_align.as_deref(), Some("text-bottom"));
        let style = sheet.compute(icon, &json!({})).unwrap();
        assert_eq!(style["breakBefore"], "page");
        assert_eq!(style["breakAfter"], "column");
        assert_eq!(style["breakInside"], "avoid");
        let other = root.last_element_child().unwrap();
        let clean = sheet.compute(other, &style).unwrap();
        assert!(clean["imageWidthEm"].is_null() && clean["breakBefore"].is_null());
        assert!(sheet.image_hint(other).width_em.is_none());
    }

    #[test]
    fn font_faces_keep_validated_descriptors_and_choose_the_covering_range() {
        let mut sheet = Sheet::default();
        sheet.parse(
            "@font-face{font-family:Book;src:url(a);font-weight:normal;font-style:italic}
             @font-face{font-family:Book;src:url(b);font-weight:200 900;font-style:italic;
                font-stretch:75% 125%;unicode-range:U+4e00-9fff, U+1F6??}
             @font-face{font-family:Book;src:url(c);font-weight:bold;font-style:normal}
             p{font-family:Book;font-style:italic;font-weight:600}",
            |src| {
                Some(
                    match src {
                        "a" => "f0",
                        "b" => "f1",
                        "c" => "f2",
                        _ => return None,
                    }
                    .into(),
                )
            },
        );
        assert_eq!(sheet.descriptors["f0"]["weight"], "400");
        assert_eq!(
            sheet.descriptors["f1"],
            json!({
                "weight":"200 900","style":"italic","stretch":"75% 125%","unicodeRange":"U+4E00-9FFF, U+1F6??"
            })
        );
        assert_eq!(sheet.descriptors["f2"]["weight"], "700");
        let doc = Document::parse("<p/>").unwrap();
        assert_eq!(
            sheet.compute(doc.root_element(), &json!({})).unwrap()["fontRef"],
            "f1"
        );
    }

    #[test]
    fn font_limit_counts_only_successfully_resolved_faces() {
        let mut css = String::from("@font-face{font-family:bad;src:url(missing)}");
        for i in 0..129 {
            css.push_str(&format!(
                "@font-face{{font-family:face{i};src:url(f{i});font-weight:bold}}"
            ));
        }
        css.push_str("p{font-family:face127}");
        let mut sheet = Sheet::default();
        sheet.parse(&css, |s| (s != "missing").then(|| s.to_owned()));
        assert_eq!(sheet.face_count, 128);
        assert_eq!(sheet.descriptors.len(), 128);
        assert!(!sheet.descriptors.contains_key("f128"));
        let doc = Document::parse("<p/>").unwrap();
        assert_eq!(
            sheet.compute(doc.root_element(), &json!({})).unwrap()["fontRef"],
            "f127"
        );
    }

    #[test]
    fn physical_and_logical_sides_follow_the_cascade() {
        let ltr = styled(
            "<p class='intro'/>",
            "p{margin-inline-start:4em;border-inline-start:4px dotted}
             .intro{margin:1em;border:2px solid;padding:1em;padding-inline-end:2em}",
        );
        assert_eq!(ltr["marginLeft"], 1.);
        assert_eq!(ltr["borderLeft"], json!({"width":2.,"style":"solid"}));
        assert_eq!(ltr["paddingRight"], 2.);
        let rtl = styled(
            "<p dir='rtl' style='margin-right:3em'/>",
            "p{margin-inline-start:1em;margin-inline-end:2em}",
        );
        assert_eq!(rtl["marginRight"], 3.);
        assert_eq!(rtl["marginLeft"], 2.);
        let vertical = styled(
            "<p/>",
            "p{writing-mode:vertical-rl;padding-block-start:1em;padding-right:2em}",
        );
        assert_eq!(vertical["paddingRight"], 2.);
    }

    #[test]
    fn logical_callout_and_text_properties_are_controlled_and_ordered() {
        let style = styled(
            "<aside class='callout' dir='rtl'/>",
            "aside{margin-inline:1em 2em;margin-inline-end:15%;padding:1em 2em;
               padding-left:3em;border-inline-start:2px solid #aaa;text-indent:10% hanging;
               background:rgb(240,240,240);color:#abc;word-spacing:0.25em;
               text-decoration-line:underline;list-style-type:upper-roman;white-space:pre-line}",
        );
        assert_eq!(style["marginRight"], 1.);
        assert_eq!(style["marginLeftPercent"], 15.);
        assert_eq!(style["paddingLeft"], 3.);
        assert_eq!(style["borderRight"], json!({"style":"solid","width":2.}));
        assert_eq!(style["textIndentPercent"], -10.);
        assert_eq!(style["backgroundColor"], "wash");
        assert_eq!(style["colorIntent"], "publisher");
        assert_eq!(style["wordSpacing"], 0.25);
        assert_eq!(style["textDecoration"], "underline");
        assert_eq!(style["listStyleType"], "upper-roman");
        assert_eq!(style["whiteSpace"], "pre-line");
        let bad = styled(
            "<img/>",
            "img{background:url(x);color:var(--ink);width:-3em;max-width:calc(3em);vertical-align:unknown;display:unknown}",
        );
        assert_eq!(bad, json!({}));
    }
}
