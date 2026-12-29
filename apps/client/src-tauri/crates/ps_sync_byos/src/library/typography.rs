use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};

pub(super) fn custom_font(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(super) fn builtin_font(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some(
            "default"
                | "genryumin"
                | "fangsong"
                | "wenkai"
                | "sans"
                | "rounded"
                | "system_sans"
                | "system_serif"
        )
    )
}

fn on_scale(value: &Value, min: f64, max: f64, step: f64) -> bool {
    value.as_f64().is_some_and(|n| {
        (min..=max).contains(&n) && ((n / step).round() * step * 100.0).round() / 100.0 == n
    })
}

fn valid_group(group: &str, data: &Value) -> bool {
    data.as_object().is_some_and(|fields| {
        fields
            .iter()
            .all(|(key, value)| match (group, key.as_str()) {
                ("font", "family") => builtin_font(value) || custom_font(value),
                ("font", "size") => on_scale(value, 12.00, 48.00, 0.50),
                ("font", "weight") => on_scale(value, 300.00, 700.00, 50.00),
                ("font", "publisherMode") => {
                    matches!(
                        value.as_str(),
                        Some("preserve" | "smart" | "body" | "uniform")
                    )
                }
                ("paragraph", "lineHeight") => {
                    value.as_f64() == Some(2.08) || on_scale(value, 1.00, 3.00, 0.05)
                }
                ("paragraph", "paragraphBefore") => on_scale(value, 0.00, 2.00, 0.05),
                ("paragraph", "paragraphAfter") => on_scale(value, 0.00, 3.00, 0.05),
                ("paragraph", "letterSpacing") => on_scale(value, -0.05, 0.30, 0.01),
                ("paragraph", "wordSpacing") => on_scale(value, 0.00, 1.00, 0.05),
                ("paragraph", "firstLineIndent") => on_scale(value, 0.00, 4.00, 0.25),
                ("paragraph", "textAlign") => matches!(
                    value.as_str(),
                    Some("publisher" | "left" | "justify" | "center" | "right")
                ),
                ("margins", "left") => on_scale(value, 0.00, 160.00, 1.00),
                ("margins", "right") => on_scale(value, 0.00, 160.00, 1.00),
                ("margins", "top") => on_scale(value, 0.00, 120.00, 1.00),
                ("margins", "bottom") => on_scale(value, 0.00, 120.00, 1.00),
                ("layout", "maxLineWidth") => {
                    on_scale(value, 20.00, 60.00, 1.00)
                        || matches!(value.as_str(), Some("auto" | "unlimited"))
                }
                ("layout", "columnGap") => on_scale(value, 16.00, 120.00, 2.00),
                ("layout", "columns") => {
                    matches!(value.as_str(), Some("auto" | "single" | "double"))
                }
                ("layout", "writingDirection") => matches!(
                    value.as_str(),
                    Some("horizontal" | "vertical-rl" | "publisher")
                ),
                ("navigation", "turnMode") => {
                    matches!(value.as_str(), Some("cover" | "slide" | "none" | "scroll"))
                }
                ("navigation", "motionSpeed") => {
                    matches!(value.as_str(), Some("standard" | "fast" | "slow"))
                }
                ("layout", "margins") => valid_group("margins", value),
                _ => false,
            })
    })
}

// v2 is a sparse preferences row. The virtual v1 row stays byte-compatible
// with clients that compare its complete set of keys on restore.
pub fn valid_typography_v2(data: &Value) -> bool {
    data["version"] == 2
        && data.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| match key.as_str() {
                "version" => true,
                "font" | "paragraph" | "layout" | "navigation" => valid_group(key, value),
                _ => false,
            })
        })
}

pub(super) fn sparse(row: &Value) -> bool {
    row["key"] == "typography.v2" || (row["target_kind"] == "book" && row["key"] == "typography.v1")
}

fn parse(row: &Value) -> Option<Value> {
    serde_json::from_str(row["value_json"].as_str()?).ok()
}

fn portable_value(row: &Value, data: &Value) -> Option<Value> {
    if row["key"] == "typography.v1" {
        // Book v1 mirrors v2 and carries the opt-in. Null explicitly resets it.
        if data.is_null() {
            return Some(Value::Null);
        }
        let mut fields = data.as_object()?.clone();
        if fields.get("enabled").is_some_and(|v| !v.is_boolean()) {
            return None;
        }
        fields.retain(|key, v| match key.as_str() {
            "fontFamily" => builtin_font(v),
            "enabled" | "usePublisherStyles" | "lineHeight" | "layoutMode" => true,
            _ => false,
        });
        return Some(Value::Object(fields));
    }
    if !valid_typography_v2(data) {
        return None;
    }
    let mut result = json!({"version":2});
    for key in ["family", "weight", "publisherMode"] {
        if let Some(v) = data["font"].get(key)
            && !(key == "family" && custom_font(v))
        {
            result["font"][key] = v.clone();
        }
    }
    if let Some(v) = data.get("paragraph") {
        result["paragraph"] = v.clone();
    }
    if let Some(v) = data["layout"].get("writingDirection") {
        result["layout"]["writingDirection"] = v.clone();
    }
    Some(result)
}

// A local font masks the last synced family. Preserve that family in the
// journal so the next size or paragraph edit doesn't reset other devices.
pub(super) fn preserve_family(
    db: &Connection,
    row: &Value,
    local: &Value,
    data: &mut Value,
) -> Result<()> {
    let path = match (row["key"].as_str(), row["target_kind"].as_str()) {
        (Some("typography.v2"), _) => "/font/family",
        (_, Some("book")) => "/fontFamily",
        _ => "/fontKey",
    };
    if !local.pointer(path).is_some_and(custom_font) {
        return Ok(());
    }
    let entity = json!([
        "personal-backup",
        "preferences",
        row["target_kind"],
        row["target_id"],
        row["key"]
    ]);
    if let Some((previous, _)) = super::applied(db, &entity.to_string())?
        && let Some(raw) = previous.row["value_json"].as_str()
        && let Some(family) = serde_json::from_str::<Value>(raw)?
            .pointer(path)
            .filter(|v| builtin_font(v))
    {
        if path == "/font/family" {
            data["font"]["family"] = family.clone();
        } else {
            data[&path[1..]] = family.clone();
        }
    }
    Ok(())
}

pub(super) fn portable(db: &Connection, row: &mut Value) -> Result<bool> {
    let Some(local) = parse(row) else {
        return Ok(false);
    };
    let Some(mut data) = portable_value(row, &local) else {
        return Ok(false);
    };
    preserve_family(db, row, &local, &mut data)?;
    row["value_json"] = json!(data.to_string());
    // A local-only edit also increments the SQLite revision. Don't publish
    // a new journal version just because the screen dimensions changed.
    row["revision"] = json!(1);
    Ok(true)
}

// Replace portable leaves (including resets), then restore only this
// device's overrides. Older journals can contain a full screen layout.
pub(super) fn merge(row: &Value, local: &Value) -> Option<Value> {
    let mut data = portable_value(row, &parse(row)?)?;
    if row["key"] == "typography.v1" {
        for key in [
            "fontSizePx",
            "marginLevel",
            "spreadColumns",
            "pageTurnAnimation",
        ] {
            if let Some(v) = local.get(key) {
                data[key] = v.clone();
            }
        }
        if custom_font(&local["fontFamily"]) {
            data["fontFamily"] = local["fontFamily"].clone();
        }
    } else {
        if !local.is_null() && !valid_typography_v2(local) {
            return None;
        }
        if let Some(v) = local["font"].get("size") {
            data["font"]["size"] = v.clone();
        }
        if custom_font(&local["font"]["family"]) {
            data["font"]["family"] = local["font"]["family"].clone();
        }
        for key in ["margins", "maxLineWidth", "columnGap", "columns"] {
            if let Some(v) = local["layout"].get(key) {
                data["layout"][key] = v.clone();
            }
        }
        if let Some(v) = local.get("navigation") {
            data["navigation"] = v.clone();
        }
    }
    Some(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn old_segments_cannot_replace_device_layout() {
        let row = json!({"key":"typography.v2","value_json":json!({
            "version":2, "font":{"family":"a".repeat(32),"size":40,"weight":500,"publisherMode":"smart"},
            "layout":{"columns":"double","margins":{"top":80},"writingDirection":"vertical-rl"},
            "paragraph":{"lineHeight":2.1},"navigation":{"turnMode":"slide"}
        }).to_string()});
        let mut local = json!({"version":2, "font":{"family":"b".repeat(32),"size":17},
            "layout":{"columns":"single","margins":{"top":4},"columnGap":22,"maxLineWidth":36},
            "navigation":{"turnMode":"scroll","motionSpeed":"fast"}});
        let merged = merge(&row, &local).unwrap();
        local["font"]["weight"] = json!(500);
        local["font"]["publisherMode"] = json!("smart");
        local["layout"]["writingDirection"] = json!("vertical-rl");
        local["paragraph"] = json!({"lineHeight":2.1});
        assert_eq!(merged, local);
    }

    #[test]
    fn whitelist_and_portability() {
        for bad in [
            json!({"version":3}),
            json!({"version":2,"font":{"size":18.11}}),
            json!({"version":2,"layout":{"margins":{"left":161}}}),
            json!({"version":2,"font":{"family":"url(x)"}}),
        ] {
            assert!(!valid_typography_v2(&bad));
        }
        let row = json!({"key":"typography.v2","value_json":json!({"version":2,"font":{"family":"a".repeat(32),"size":18.5},"paragraph":{"letterSpacing":-0.03},"layout":{"columns":"double","columnGap":54}}).to_string()});
        let data = portable_value(&row, &parse(&row).unwrap()).unwrap();
        assert_eq!(
            data,
            json!({"version":2,"paragraph":{"letterSpacing":-0.03}})
        );
    }
}
