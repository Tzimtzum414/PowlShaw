use super::*;

const SIDES: [&str; 4] = ["top", "right", "bottom", "left"];
const STYLES: [&str; 5] = ["none", "solid", "dashed", "dotted", "double"];
fn width(s: &str, size: f64) -> Option<f64> {
    match s {
        "thin" => Some(1.),
        "medium" => Some(3.),
        "thick" => Some(5.),
        _ => Some(em(s, size)? * size * 16.),
    }
}

fn logical(fields: &mut Fields, name: &str, value: &str) -> bool {
    for axis in ["inline", "block"] {
        for prop in ["margin", "padding", "border"] {
            let prefix = format!("{prop}-{axis}");
            let Some(rest) = name.strip_prefix(&prefix) else {
                continue;
            };
            if !matches!(rest, "" | "-width" | "-style") {
                continue;
            }
            if prop == "border" && rest.is_empty() {
                for end in ["start", "end"] {
                    expand(fields, format!("{prefix}-{end}"), value.into());
                }
            } else {
                let parts: Vec<_> = value.split_ascii_whitespace().collect();
                if (1..=2).contains(&parts.len()) {
                    fields.insert(format!("{prefix}-start{rest}"), parts[0].into());
                    fields.insert(format!("{prefix}-end{rest}"), parts[parts.len() - 1].into());
                }
            }
            return true;
        }
    }
    false
}

// Logical sides are resolved after inheritance, including vertical-rl books.
fn physical(fields: &Fields, style: &V) -> Option<Fields> {
    if !fields
        .keys()
        .any(|k| k.contains("-inline-") || k.contains("-block-"))
    {
        return None;
    }
    let mut sides = if style["writingMode"] == "vertical-rl" {
        ["right", "bottom", "left", "top"]
    } else {
        SIDES
    };
    if style["_direction"] == "rtl" {
        sides.swap(1, 3);
    }
    let mut out = fields.clone();
    for (logical, side) in ["block-start", "inline-end", "block-end", "inline-start"]
        .into_iter()
        .zip(sides)
    {
        for (name, value) in fields.iter().filter(|(k, _)| k.contains(logical)) {
            out.insert(name.replace(logical, side), value.clone());
        }
    }
    Some(out)
}

pub(super) fn expand(fields: &mut Fields, name: String, value: String) {
    if (name.contains("-inline") || name.contains("-block")) && logical(fields, &name, &value) {
        return;
    }
    let parts: Vec<_> = value.split_ascii_whitespace().collect();
    match name.as_str() {
        "margin" | "padding" | "border-style" | "border-width" => {
            let values = match parts.as_slice() {
                [a] => [a, a, a, a],
                [a, b] => [a, b, a, b],
                [a, b, c] => [a, b, c, b],
                [a, b, c, d] => [a, b, c, d],
                _ => return,
            };
            for (side, v) in SIDES.iter().zip(values) {
                let key = if let Some(prop) = name.strip_prefix("border-") {
                    format!("border-{side}-{prop}")
                } else {
                    format!("{name}-{side}")
                };
                fields.insert(key, (*v).into());
            }
        }
        "border"
        | "border-left"
        | "border-right"
        | "border-top"
        | "border-bottom"
        | "border-inline-start"
        | "border-inline-end"
        | "border-block-start"
        | "border-block-end" => {
            let style = parts
                .iter()
                .copied()
                .find(|s| STYLES.contains(s))
                .unwrap_or("none");
            let w = parts
                .iter()
                .copied()
                .find(|s| width(s, 1.).is_some())
                .unwrap_or("medium");
            for side in
                SIDES
                    .into_iter()
                    .chain(["inline-start", "inline-end", "block-start", "block-end"])
            {
                if name == "border" && SIDES.contains(&side) || name == format!("border-{side}") {
                    fields.insert(format!("border-{side}-style"), style.into());
                    fields.insert(format!("border-{side}-width"), w.into());
                }
            }
        }
        _ => {
            fields.insert(name.trim_start_matches("page-").into(), value);
        }
    }
}

fn em(s: &str, size: f64) -> Option<f64> {
    if s.ends_with("px") || s.ends_with("pt") || s.ends_with("rem") {
        Some(length(s)? / size)
    } else {
        length(s)
    }
}

pub(super) fn apply(fields: &Fields, parent: &V, style: &mut V) {
    // Sheet::compute clones the parent before applying local declarations.
    for key in ["backgroundColor", "dropCapLines", "dropCapChars"] {
        style.as_object_mut().unwrap().remove(key);
    }
    apply_local(fields, parent, style);
}

fn apply_local(fields: &Fields, parent: &V, style: &mut V) {
    if let Some(dir @ ("rtl" | "ltr")) = fields.get("direction").map(String::as_str) {
        style["_direction"] = json!(dir);
    }
    let resolved = physical(fields, style);
    let fields = resolved.as_ref().unwrap_or(fields);
    let get = |name: &str| fields.get(name).map(String::as_str);
    if let Some(raw) = get("font-size") {
        let inherited = parent["relativeFontSize"].as_f64().unwrap_or(1.);
        let ratio = if let Some(v) = raw.strip_suffix('%') {
            v.parse::<f64>().ok().map(|n| n / 100. * inherited)
        } else if raw.ends_with("em") && !raw.ends_with("rem") {
            length(raw).map(|n| n * inherited)
        } else {
            length(raw)
        };
        if let Some(r) = ratio.filter(|v| v.is_finite()) {
            style["relativeFontSize"] = json!(r.clamp(0.5, 3.));
        }
    }
    let size = style["relativeFontSize"].as_f64().unwrap_or(1.);
    for (css, key, min, max) in [
        ("line-height", "relativeLineHeight", 1., 3.),
        ("word-spacing", "wordSpacing", -0.1, 1.),
        ("letter-spacing", "letterSpacing", -0.05, 0.3),
        ("text-indent", "textIndent", -4., 4.),
        ("margin-left", "marginLeft", -4., 8.),
        ("margin-right", "marginRight", -4., 8.),
        ("padding-top", "paddingTop", 0., 4.),
        ("padding-bottom", "paddingBottom", 0., 4.),
        ("padding-left", "paddingLeft", 0., 8.),
        ("padding-right", "paddingRight", 0., 8.),
    ] {
        let Some(mut raw) = get(css) else { continue };
        let hanging = css == "text-indent" && raw.split_ascii_whitespace().any(|w| w == "hanging");
        if css == "text-indent" {
            raw = raw
                .split_ascii_whitespace()
                .find(|v| !matches!(*v, "hanging" | "each-line"))
                .unwrap_or("");
        }
        let direction = if hanging { -1. } else { 1. };
        if let Some(percent) = raw
            .strip_suffix('%')
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|v| v.is_finite())
        {
            let percent = direction * percent;
            if matches!(key, "textIndent" | "marginLeft" | "marginRight") {
                style.as_object_mut().unwrap().remove(key);
                style[format!("{key}Percent")] = json!(if key == "textIndent" {
                    percent.clamp(-25., 25.)
                } else {
                    percent.clamp(0., 40.)
                });
            } else if css == "line-height" {
                style[key] = json!((percent / 100.).clamp(1., 3.));
            }
        } else if let Some(n) = em(raw, size) {
            style
                .as_object_mut()
                .unwrap()
                .remove(&format!("{key}Percent"));
            style[key] = json!((n * direction).clamp(min, max));
        }
    }
    for (name, key) in [("margin-top", "before"), ("margin-bottom", "after")] {
        if let Some(n) = get(name).and_then(|s| em(s, size)) {
            style["blockSpacing"][key] = json!(n.clamp(0., 4.));
        }
    }
    for (side, key) in SIDES
        .iter()
        .zip(["borderTop", "borderRight", "borderBottom", "borderLeft"])
    {
        let kind = get(&format!("border-{side}-style")).filter(|s| STYLES.contains(s));
        let w = get(&format!("border-{side}-width")).and_then(|s| width(s, size));
        if kind.is_some() || w.is_some() {
            let kind = kind.unwrap_or("none");
            style[key] =
                json!({"style":kind,"width":if kind=="none"{0.}else{w.unwrap_or(3.).clamp(0.,8.)}});
        }
    }
    if let Some(n) = get("border-radius").and_then(|s| width(s, size)) {
        style["borderRadius"] = json!(n.clamp(0., 24.));
    }
    for (name, key) in [
        ("break-before", "breakBefore"),
        ("break-after", "breakAfter"),
        ("break-inside", "breakInside"),
    ] {
        if let Some(s) = get(name) {
            let v = match s {
                "always" | "left" | "right" | "recto" | "verso" => "page",
                "avoid-page" | "avoid-column" => "avoid",
                v => v,
            };
            if matches!(v, "auto" | "avoid")
                || key != "breakInside" && matches!(v, "column" | "page")
            {
                style[key] = json!(v);
            }
        }
    }

    if let Some(v @ ("normal" | "small-caps" | "all-small-caps")) = get("font-variant-caps") {
        style["fontVariantCaps"] = json!(v);
    }
    if let Some(v) = get("background-color").and_then(intent) {
        style["backgroundColor"] = json!(v);
    }
    if let Some(v) = get("color").and_then(intent) {
        style["colorIntent"] = json!(if v == "none" { "none" } else { "publisher" });
    }
    if let Some(v) = get("initial-letter")
        .and_then(|s| s.split_ascii_whitespace().next())
        .and_then(|s| s.parse::<u8>().ok())
        .filter(|n| *n >= 2)
    {
        style["dropCapLines"] = json!(v.min(6));
        style["dropCapChars"] = json!(1);
    }
    if let Some(n) = get("drop-cap-chars").and_then(|s| s.parse::<u8>().ok()) {
        style["dropCapChars"] = json!(n.clamp(1, 4));
    }
    if let Some(v @ ("inline" | "inline-block" | "block" | "none")) = get("display") {
        style["imageDisplay"] = json!(v);
    }
    if let Some(
        v @ ("baseline" | "middle" | "top" | "bottom" | "text-top" | "text-bottom" | "sub"
        | "super"),
    ) = get("vertical-align")
    {
        style["imageVerticalAlign"] = json!(v);
    }
    for (name, key) in [
        ("width", "imageWidthEm"),
        ("height", "imageHeightEm"),
        ("max-width", "imageMaxWidthEm"),
        ("max-height", "imageMaxHeightEm"),
    ] {
        let Some(raw) = get(name) else { continue };
        let value = if let Some(pct) = raw.strip_suffix('%') {
            pct.parse::<f64>().ok().map(|v| v / 100.)
        } else if raw.ends_with("em") || raw.ends_with("px") || raw.ends_with("pt") {
            em(raw, size)
        } else {
            None
        };
        if let Some(v) = value.filter(|n| n.is_finite() && *n > 0.) {
            style[key] = json!(v.clamp(0.1, 64.));
        }
    }
}

// Colors are hints for the reader's contrast-safe palette, never raw publisher CSS.
fn intent(value: &str) -> Option<&'static str> {
    match value {
        "transparent" | "none" => return Some("none"),
        "white" | "whitesmoke" | "ivory" | "snow" | "beige" => return Some("wash"),
        "gray" | "grey" | "lightgray" | "lightgrey" | "silver" => return Some("panel"),
        "black" | "red" | "blue" | "green" | "yellow" | "navy" | "maroon" | "teal" => {
            return Some("publisher");
        }
        _ => {}
    }
    if let Some(rgb) = value
        .strip_prefix("rgb(")
        .or_else(|| value.strip_prefix("rgba("))
    {
        let mut parts = rgb.strip_suffix(')')?.split(',').map(str::trim);
        let r = parts.next()?.parse::<u8>().ok()?;
        let g = parts.next()?.parse::<u8>().ok()?;
        let b = parts.next()?.parse::<u8>().ok()?;
        let alpha = if value.starts_with("rgba(") {
            parts.next()?.parse::<f64>().ok()?
        } else {
            1.
        };
        if parts.next().is_some() || !(0.0..=1.0).contains(&alpha) {
            return None;
        }
        return intent(&format!(
            "#{r:02x}{g:02x}{b:02x}{:02x}",
            (alpha * 255.).round() as u8
        ));
    }
    let hex = value.strip_prefix('#')?;
    if !matches!(hex.len(), 3 | 4 | 6 | 8) || !hex.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let step = if hex.len() <= 4 { 1 } else { 2 };
    let channel = |i: usize| {
        u8::from_str_radix(&hex[i * step..(i + 1) * step], 16)
            .ok()
            .map(|n| if step == 1 { n * 17 } else { n })
    };
    let a = if hex.len() == 4 * step {
        channel(3)?
    } else {
        255
    };
    let min = channel(0)?.min(channel(1)?).min(channel(2)?);
    Some(if a == 0 {
        "none"
    } else if a < 64 || min >= 232 {
        "wash"
    } else if min >= 160 {
        "panel"
    } else {
        "publisher"
    })
}

// The base declaration allowlist is intentionally narrow. Parse each extension
// within cssparser's declaration boundary, delegating standard properties to
// the same tokenizer and shorthand expander as the rest of Sheet.
fn extended(p: &mut Parser, face: bool) -> Fields {
    let mut fields = Fields::new();
    for _ in 0..128 {
        if p.is_exhausted() {
            break;
        }
        let _: Result<(), ParseError<'_, ()>> = p.parse_until_after(Delimiter::Semicolon, |v| {
            let declaration = v.position();
            let name = v.expect_ident_cloned()?.to_ascii_lowercase();
            v.expect_colon()?;
            let key = match name.as_str() {
                "unicode-range" | "font-stretch" if face => name.as_str(),
                "font-variant" | "font-variant-caps" => "font-variant-caps",
                "background" | "background-color" => "background-color",
                "-webkit-initial-letter" | "initial-letter" | "drop-cap-lines" => "initial-letter",
                "drop-cap-chars" | "color" | "display" | "max-width" | "max-height"
                | "direction" => &name,
                _ if ["margin-", "padding-", "border-"].iter().any(|prefix| {
                    name.strip_prefix(*prefix)
                        .is_some_and(|r| r.starts_with("inline") || r.starts_with("block"))
                }) =>
                {
                    &name
                }
                _ => {
                    // Give the base parser a bounded input of its own. Its
                    // semicolon recovery must not consume the next declaration.
                    while v.next().is_ok() {}
                    let mut input = ParserInput::new(v.slice_from(declaration));
                    fields.extend(declarations(&mut Parser::new(&mut input), face));
                    return Ok(());
                }
            };
            if key.len() > 64 {
                return Err(v.new_custom_error(()));
            }
            let start = v.position();
            while v.next().is_ok() {}
            let value = v.slice_from(start).trim();
            if !value.is_empty()
                && value.len() <= 1024
                && value.is_ascii()
                && !value.contains(['!', ';', '{', '}', '\\'])
            {
                expand(&mut fields, key.into(), value.to_ascii_lowercase());
            }
            Ok(())
        });
    }
    fields
}

impl Sheet {
    // Parse extra fields alongside the existing rules so all properties share
    // specificity, source order, work accounting and the same resource limits.
    fn parse_publisher<'a>(
        &mut self,
        css: &str,
        fonts: &mut Fonts<'a>,
        mut resolve: impl FnMut(&mut Fonts<'a>, &str) -> Option<String>,
    ) {
        let mut input = ParserInput::new(css);
        let mut parser = Parser::new(&mut input);
        while !parser.is_exhausted() && self.rules.len() < 2048 {
            let start = parser.position();
            let head: Result<_, ParseError<'_, ()>> = parser.parse_until_before(
                Delimiter::CurlyBracketBlock | Delimiter::Semicolon,
                |p| {
                    while p.next().is_ok() {}
                    Ok(p.slice_from(start).trim())
                },
            );
            if !matches!(parser.next(), Ok(Token::CurlyBracketBlock)) {
                continue;
            }
            let Ok(head) = head else { continue };
            let face = head.eq_ignore_ascii_case("@font-face");
            if head.len() > 2048 || (!face && head.starts_with('@')) {
                continue;
            }
            let Ok(fields) = parser.parse_nested_block::<_, _, ()>(|p| Ok(extended(p, face)))
            else {
                continue;
            };
            if face {
                if self.face_count >= crate::publisher_fonts::MAX_FONTS {
                    continue;
                }
                let (Some(family), Some(src)) = (fields.get("font-family"), fields.get("src"))
                else {
                    continue;
                };
                let Some(id) = src.lines().find_map(|src| resolve(fonts, src)) else {
                    continue;
                };
                let descriptor = crate::publisher_fonts::descriptors(&fields);
                let weight = descriptor["weight"]
                    .as_str()
                    .and_then(|s| s.split_whitespace().next()?.parse().ok())
                    .unwrap_or(400);
                let italic = matches!(descriptor["style"].as_str(), Some("italic" | "oblique"));
                if descriptor != json!({}) {
                    fonts.descriptors.entry(id.clone()).or_insert(descriptor);
                }
                self.faces
                    .entry(family.trim().to_lowercase())
                    .or_default()
                    .push((weight, italic, id));
                self.face_count += 1;
            } else if !fields.is_empty() {
                let fields = std::rc::Rc::new(fields);
                for part in head.split(',').map(str::trim) {
                    if self.rules.len() >= 2048 {
                        break;
                    }
                    // A first-letter rule can supply a drop cap, never the
                    // paragraph's font size, margins or background.
                    if let Some(base) = part
                        .strip_suffix("::first-letter")
                        .or_else(|| part.strip_suffix(":first-letter"))
                    {
                        let Some(mut sel) =
                            Selector::parse(if base.is_empty() { "*" } else { base })
                        else {
                            continue;
                        };
                        if fields.contains_key("initial-letter") {
                            let mut cap = Fields::new();
                            for key in ["initial-letter", "drop-cap-chars"] {
                                if let Some(v) = fields.get(key) {
                                    cap.insert(key.into(), v.clone());
                                }
                            }
                            sel.1 += 1;
                            self.rules.push((sel, std::rc::Rc::new(cap)));
                        }
                    } else if let Some(sel) = Selector::parse(part) {
                        self.rules.push((sel, fields.clone()));
                    }
                }
            }
        }
    }
    pub(crate) fn load_publisher<'a>(
        root: Node,
        key: &str,
        entries: &Entries<'a>,
        z: &mut ZipArchive<&mut File>,
        fonts: &mut Fonts<'a>,
        sheets: &std::collections::HashSet<&str>,
        budget: &mut usize,
    ) -> Self {
        if *budget == 0 {
            return Self::load(root, key, entries, z, fonts, sheets, budget);
        }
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
            sheet.parse_publisher(&css, fonts, |fonts, src| {
                fonts.resolve(z, entries, base, src)
            });
        }
        sheet.rules.sort_by_key(|(sel, _)| sel.1);
        sheet
    }
    pub(crate) fn compute_publisher(&mut self, node: Node, parent: &V, fonts: &Fonts) -> Option<V> {
        let mut inherited;
        let parent = if let Some(dir @ ("rtl" | "ltr")) = node.attribute("dir") {
            inherited = parent.clone();
            inherited["_direction"] = json!(dir);
            &inherited
        } else {
            parent
        };
        let mut style = self.compute(node, parent)?;
        if let Some(css) = node.attribute("style").filter(|s| s.len() <= 4096) {
            let fields = extended(&mut Parser::new(&mut ParserInput::new(css)), false);
            apply_local(&fields, parent, &mut style);
        }
        if !matches!(node.tag_name().name(), "img" | "image") {
            style
                .as_object_mut()?
                .retain(|k, _| !k.starts_with("image"));
        }
        if node.attribute("class").is_some_and(|s| {
            s.split_ascii_whitespace()
                .any(|v| matches!(v, "dropcap" | "drop-cap"))
        }) {
            if style["dropCapLines"].is_null() {
                style["dropCapLines"] = json!(2);
            }
            if style["dropCapChars"].is_null() {
                style["dropCapChars"] = json!(1);
            }
        }
        // A variable face covers its entire interval, not just its lower bound.
        if !fonts.descriptors.is_empty()
            && let Some(list) = style["_family"]
                .as_str()
                .and_then(|s| s.split(',').find_map(|f| self.faces.get(f.trim())))
        {
            let w = style["fontWeight"].as_u64().unwrap_or(400);
            let italic = style["fontStyle"] == "italic";
            if let Some((_, _, id)) = list.iter().min_by_key(|(lo, slant, id)| {
                let hi = fonts
                    .descriptors
                    .get(id)
                    .and_then(|d| {
                        d["weight"]
                            .as_str()?
                            .split_whitespace()
                            .nth(1)?
                            .parse()
                            .ok()
                    })
                    .unwrap_or(*lo);
                (
                    *slant != italic,
                    lo.saturating_sub(w).max(w.saturating_sub(hi)),
                )
            }) {
                style["fontRef"] = json!(id);
            }
        }
        Some(style)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use roxmltree::Document;

    #[test]
    fn image_hints_survive_the_cascade_without_leaking_into_text() {
        let doc = Document::parse(
            r#"<p><img style="height:125%;vertical-align:text-bottom;display:inline-block"/></p>"#,
        )
        .unwrap();
        let mut sheet = Sheet::default();
        let mut fonts = Fonts::default();
        sheet.parse_publisher(
            "img{width:1.5em;max-height:2em;max-width:32px;display:block}",
            &mut fonts,
            |_, _| None,
        );
        let node = doc.root_element().first_element_child().unwrap();
        let image = sheet.compute_publisher(node, &json!({}), &fonts).unwrap();
        assert_eq!(image["imageDisplay"], "inline-block");
        assert_eq!(image["imageHeightEm"], 1.25);
        assert_eq!(image["imageMaxHeightEm"], 2.);
        assert_eq!(image["imageMaxWidthEm"], 2.);
        assert_eq!(image["imageWidthEm"], 1.5);
        assert_eq!(image["imageVerticalAlign"], "text-bottom");
    }

    #[test]
    fn logical_box_and_caps_have_separate_owners() {
        let doc = Document::parse("<div><p/></div>").unwrap();
        let mut sheet = Sheet::default();
        let mut fonts = Fonts::default();
        sheet.parse_publisher("div{writing-mode:vertical-rl;margin-inline:1em 2em;padding-block-start:16px;border-inline-start:2px solid;background:#fafafa;font-variant:small-caps;initial-letter:3;drop-cap-chars:2;page-break-before:always;break-inside:avoid-column}p{text-indent:15% hanging}", &mut fonts, |_,_| None);
        let root = doc.root_element();
        let parent = sheet.compute_publisher(root, &json!({}), &fonts).unwrap();
        assert_eq!(parent["blockSpacing"], json!({"before":1.,"after":2.}));
        assert_eq!(parent["paddingRight"], 1.);
        assert_eq!(parent["borderTop"]["width"], 2.);
        assert_eq!(parent["backgroundColor"], "wash");
        assert_eq!(parent["breakBefore"], "page");
        assert_eq!(parent["breakInside"], "avoid");
        assert_eq!(parent["dropCapLines"], 3);
        assert_eq!(parent["dropCapChars"], 2);
        let child = sheet
            .compute_publisher(root.first_element_child().unwrap(), &parent, &fonts)
            .unwrap();
        assert_eq!(child["fontVariantCaps"], "small-caps");
        assert_eq!(child["textIndentPercent"], -15.);
        for key in [
            "backgroundColor",
            "paddingRight",
            "borderTop",
            "dropCapLines",
            "breakInside",
        ] {
            assert!(child[key].is_null());
        }
        assert_eq!(intent("rgba(0,0,0,0)"), Some("none"));
        assert_eq!(intent("url(x)"), None);
    }

    #[test]
    fn first_letter_style_is_limited_to_drop_caps() {
        let mut sheet = Sheet::default();
        let mut fonts = Fonts::default();
        sheet.parse_publisher(
            "p::first-letter{initial-letter:4 3;font-size:3em}p{margin-inline-start:1em}",
            &mut fonts,
            |_, _| None,
        );
        let doc = Document::parse("<div dir='rtl'><p/></div>").unwrap();
        let div = doc.root_element();
        let base = sheet.compute_publisher(div, &json!({}), &fonts).unwrap();
        let style = sheet
            .compute_publisher(div.first_element_child().unwrap(), &base, &fonts)
            .unwrap();
        assert_eq!(style["marginRight"], 1.);
        assert_eq!(style["dropCapLines"], 4);
        assert!(style["relativeFontSize"].is_null());
    }

    #[test]
    fn broken_face_does_not_hide_later_rules_or_leak_source_text() {
        let mut sheet = Sheet::default();
        let mut fonts = Fonts::default();
        sheet.parse_publisher("@font-face{font-family:bad;src:url(bad)} @font-face{font-family:book;src:url(ok);font-weight:200 900;font-style:italic;font-stretch:90%;unicode-range:U+4E00-9FFF}p{font-family:book}", &mut fonts, |_,src| (src=="ok").then(||"f0".into()));
        assert_eq!(sheet.face_count, 1);
        assert_eq!(
            fonts.descriptors["f0"],
            json!({"weight":"200 900","style":"italic","stretch":"90%","unicodeRange":"U+4E00-9FFF"})
        );
        assert_eq!(
            sheet
                .compute_publisher(
                    Document::parse("<p/>").unwrap().root_element(),
                    &json!({}),
                    &fonts
                )
                .unwrap()["fontRef"],
            "f0"
        );
    }
}
