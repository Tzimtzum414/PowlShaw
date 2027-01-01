//! Preferences only. Session IDs and deduplication stay in the existing
//! append-only reading journal, and per-book overrides remain local to books.
use anyhow::{Result, ensure};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub const SETTINGS_KEY: &str = "reading_habits_v1";
const TYPOGRAPHY: &str = "typography";
const STYLE: &str = "defaultHighlightStyle";

fn valid_style(style: &str) -> bool {
    matches!(style, "fill" | "line" | "wave")
}

// Early v1 journal payloads used "underline" for the reader's "line".
fn read_style<'de, D: serde::Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    let style = String::deserialize(input)?;
    Ok(if style == "underline" {
        "line".into()
    } else {
        style
    })
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableReadingHabitsV1 {
    pub idle_pause_minutes: Option<u16>,
    #[serde(deserialize_with = "read_style")]
    pub default_highlight_style: String,
    pub preferred_dictionary_ids: Vec<String>,
    pub preferred_translation_profile: Option<String>,
    pub show_annotations_by_default: bool,
}

impl PortableReadingHabitsV1 {
    pub fn validate(&self) -> Result<()> {
        let mut seen = HashSet::new();
        ensure!(
            self.idle_pause_minutes != Some(0)
                && valid_style(&self.default_highlight_style)
                && self.preferred_dictionary_ids.len() <= 256
                && self
                    .preferred_dictionary_ids
                    .iter()
                    .all(|id| super::valid_id(id) && seen.insert(id))
                && self
                    .preferred_translation_profile
                    .as_deref()
                    .map_or(true, super::valid_id),
            "invalid reading habits"
        );
        Ok(())
    }

    pub fn show_annotations(&self, hide_annotations: Option<bool>) -> bool {
        hide_annotations.map_or(self.show_annotations_by_default, |hidden| !hidden)
    }
}

pub fn apply_habits(db: &Connection, habits: &PortableReadingHabitsV1) -> Result<()> {
    habits.validate()?;
    super::schema::ensure_schema(db)?;
    super::atomic(db, || {
        let mut local = super::client_setting(db, SETTINGS_KEY)?.unwrap_or_else(|| json!({}));
        let fields = local
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!("invalid reading habits"))?;
        let Value::Object(portable) = serde_json::to_value(habits)? else {
            anyhow::bail!("invalid reading habits")
        };
        fields.extend(portable);
        super::set_client_setting(db, SETTINGS_KEY, &local)?;
        let mut typography = super::client_setting(db, TYPOGRAPHY)?.unwrap_or_else(|| json!({}));
        ensure!(typography.is_object(), "invalid typography");
        typography[STYLE] = json!(habits.default_highlight_style);
        super::set_client_setting(db, TYPOGRAPHY, &typography)?;
        db.execute(
            "INSERT INTO reading_habits_ext(singleton,habits_json) VALUES (1,?1)
         ON CONFLICT(singleton) DO UPDATE SET habits_json=excluded.habits_json",
            [serde_json::to_string(habits)?],
        )?;
        Ok(())
    })
}

const PORTABLE_FIELDS: [&str; 5] = [
    "idlePauseMinutes",
    "defaultHighlightStyle",
    "preferredDictionaryIds",
    "preferredTranslationProfile",
    "showAnnotationsByDefault",
];

pub(super) fn remove_habits(db: &Connection) -> Result<()> {
    super::schema::ensure_schema(db)?;
    super::atomic(db, || {
        db.execute("DELETE FROM reading_habits_ext", [])?;
        if let Some(mut local) = super::client_setting(db, SETTINGS_KEY)? {
            if let Some(fields) = local.as_object_mut() {
                for field in PORTABLE_FIELDS {
                    fields.remove(field);
                }
                if fields.is_empty() {
                    super::delete_setting(db, SETTINGS_KEY)?;
                } else {
                    super::set_client_setting(db, SETTINGS_KEY, &local)?;
                }
            } else {
                super::delete_setting(db, SETTINGS_KEY)?;
            }
        }
        if let Some(mut typography) = super::client_setting(db, TYPOGRAPHY)?
            && let Some(fields) = typography.as_object_mut()
            && fields.remove(STYLE).is_some()
        {
            super::set_client_setting(db, TYPOGRAPHY, &typography)?;
        }
        Ok(())
    })
}

pub fn export_habits(db: &Connection) -> Result<Option<PortableReadingHabitsV1>> {
    super::schema::ensure_schema(db)?;
    let data = super::client_setting(db, SETTINGS_KEY)?.unwrap_or(Value::Null);
    let mut value = json!({
        "idlePauseMinutes": null, "defaultHighlightStyle": "fill",
        "preferredDictionaryIds": [], "preferredTranslationProfile": null,
        "showAnnotationsByDefault": true
    });
    let mut present = false;
    for (key, field) in value.as_object_mut().unwrap() {
        if let Some(setting) = data.get(key) {
            present = true;
            *field = setting.clone();
        }
    }
    if data.get(STYLE).is_none()
        && let Some(typography) = super::client_setting(db, TYPOGRAPHY)?
        && let Some(style) = typography[STYLE].as_str().filter(|s| valid_style(s))
    {
        value[STYLE] = json!(style);
        present = true;
    }
    if present {
        let habits: PortableReadingHabitsV1 = super::decode(&value.to_string())?;
        habits.validate()?;
        return Ok(Some(habits));
    }
    let value = super::json_rows::<PortableReadingHabitsV1>(
        db,
        "SELECT habits_json FROM reading_habits_ext",
    )?
    .pop();
    if let Some(habits) = &value {
        habits.validate()?;
    }
    Ok(value)
}
