use serde_json::Value;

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
                ("font", "family") => {
                    matches!(
                        value.as_str(),
                        Some(
                            "default"
                                | "genryumin"
                                | "fangsong"
                                | "wenkai"
                                | "system_sans"
                                | "system_serif"
                        )
                    ) || value
                        .as_str()
                        .is_some_and(|v| v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                }
                ("font", "size") => on_scale(value, 12.00, 48.00, 0.50),
                ("font", "weight") => on_scale(value, 300.00, 700.00, 50.00),
                ("font", "publisherMode") => {
                    matches!(value.as_str(), Some("preserve" | "body" | "uniform"))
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

// Book v1 carries the opt-in alongside its legacy mirrors, never inside
// a global v2 value. Null remains the explicit two-row reset marker.
pub(super) fn valid_book_switch(row: &Value) -> bool {
    row["value_json"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .is_some_and(|v| {
            v.is_null() || (v.is_object() && v.get("enabled").is_none_or(Value::is_boolean))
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

pub(super) fn portable(row: &mut Value) -> bool {
    let Some(data) = row["value_json"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
    else {
        return false;
    };
    // Only the selected opaque reference is portable, never a name, path or file.
    valid_typography_v2(&data)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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
        let mut row = json!({"value_json":json!({"version":2,"font":{"family":"a".repeat(32),"size":18.5},"paragraph":{"letterSpacing":-0.03},"layout":{"columns":"double","columnGap":54}}).to_string()});
        assert!(portable(&mut row));
        let data: Value = serde_json::from_str(row["value_json"].as_str().unwrap()).unwrap();
        assert_eq!(data["font"], json!({"size":18.5,"family":"a".repeat(32)}));
    }
}
