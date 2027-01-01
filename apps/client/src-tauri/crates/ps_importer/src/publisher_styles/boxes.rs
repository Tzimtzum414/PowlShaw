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
pub(super) fn expand(fields: &mut Fields, name: String, value: String) {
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
        "border" | "border-left" | "border-right" | "border-top" | "border-bottom" => {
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
            for side in SIDES {
                if name == "border" || name == format!("border-{side}") {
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
        if let Some(r) = ratio {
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
        let Some(raw) = get(css) else { continue };
        if let Some(percent) = raw.strip_suffix('%').and_then(|s| s.parse::<f64>().ok()) {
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
            style[key] = json!(n.clamp(min, max));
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
                "always" => "page",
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
}
