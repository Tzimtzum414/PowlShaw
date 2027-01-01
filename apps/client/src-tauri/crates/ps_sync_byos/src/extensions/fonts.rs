use super::{
    assets::{AssetKind, AssetReferenceV1, validate_digest},
    schema::ensure_schema,
    valid_id, valid_label,
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub const MAX_RECENTS: usize = 30;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PortableFontRef {
    Builtin {
        key: String,
    },
    Imported {
        #[serde(rename = "contentDigest")]
        content_digest: String,
        #[serde(rename = "faceIndex")]
        face_index: u32,
    },
}

impl PortableFontRef {
    pub fn validate(&self) -> Result<()> {
        match self {
            Self::Builtin { key } => ensure!(valid_id(key), "invalid builtin font"),
            Self::Imported { content_digest, .. } => validate_digest(content_digest)?,
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableFontPreferenceV1 {
    pub family: PortableFontRef,
    pub weight: u16,
    pub visual_scale: f32,
    pub publisher_mode: String,
}

impl PortableFontPreferenceV1 {
    pub fn validate(&self) -> Result<()> {
        self.family.validate()?;
        ensure!(
            (300..=700).contains(&self.weight)
                && self.weight % 50 == 0
                && (0.7..=1.5).contains(&self.visual_scale)
                && (self.visual_scale * 20.0 - (self.visual_scale * 20.0).round()).abs() < 0.0001
                && matches!(
                    self.publisher_mode.as_str(),
                    "smart" | "preserve" | "uniform" | "body"
                ),
            "typography_invalid"
        );
        Ok(())
    }

    pub(super) fn normalized(&self) -> Self {
        let mut copy = self.clone();
        if copy.publisher_mode == "body" {
            copy.publisher_mode = "smart".into();
        }
        copy
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableFontFaceV1 {
    pub content_digest: String,
    pub face_index: u32,
    pub family_name: String,
    pub face_name: String,
    pub weight: u16,
    pub italic: bool,
    pub asset: Option<AssetReferenceV1>,
}

impl PortableFontFaceV1 {
    pub fn validate(&self) -> Result<()> {
        validate_digest(&self.content_digest)?;
        ensure!(
            valid_label(&self.family_name)
                && valid_label(&self.face_name)
                && (1..=1000).contains(&self.weight),
            "invalid font face"
        );
        if let Some(asset) = &self.asset {
            asset.validate()?;
            ensure!(
                asset.kind == AssetKind::Font && asset.content_digest == self.content_digest,
                "font asset mismatch"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FontFamilyRuleV1 {
    pub family_name: String,
    pub faces: Vec<PortableFontRef>,
}

impl FontFamilyRuleV1 {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            valid_label(&self.family_name) && !self.faces.is_empty(),
            "invalid family rule"
        );
        validate_list(&self.faces, 128)
    }
}

pub(super) fn validate_list(refs: &[PortableFontRef], max: usize) -> Result<()> {
    ensure!(refs.len() <= max, "font list too long");
    let mut seen = HashSet::new();
    for family in refs {
        family.validate()?;
        ensure!(seen.insert(family), "duplicate font reference");
    }
    Ok(())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableFontsV1 {
    pub preference: Option<PortableFontPreferenceV1>,
    pub faces: Vec<PortableFontFaceV1>,
    pub favorites: Vec<PortableFontRef>,
    pub recents: Vec<PortableFontRef>,
    pub family_rules: Vec<FontFamilyRuleV1>,
}

impl PortableFontsV1 {
    pub fn validate(&self) -> Result<()> {
        if let Some(p) = &self.preference {
            p.validate()?;
        }
        validate_list(&self.favorites, 1024)?;
        validate_list(&self.recents, MAX_RECENTS)?;
        let mut faces = HashSet::new();
        for face in &self.faces {
            face.validate()?;
            ensure!(
                faces.insert((&face.content_digest, face.face_index)),
                "duplicate font face"
            );
        }
        let mut names = HashSet::new();
        for rule in &self.family_rules {
            rule.validate()?;
            ensure!(
                names.insert(&rule.family_name),
                "duplicate font family rule"
            );
        }
        Ok(())
    }
}

pub(super) const FAVORITES: &str = "font_favorites_v1";
pub(super) const RECENTS: &str = "font_recents_v1";
pub(super) const GROUPS: &str = "font_groups_v1";

fn custom_id(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

fn native_key(value: &Value) -> Option<&str> {
    value.as_str().or_else(|| value["fontKey"].as_str())
}

fn native_refs(items: &[Value], limit: usize) -> Vec<PortableFontRef> {
    let mut seen = HashSet::new();
    items
        .iter()
        .filter_map(native_key)
        .filter(|key| valid_id(key) && !custom_id(key) && seen.insert(*key))
        .take(limit)
        .map(|key| PortableFontRef::Builtin { key: key.into() })
        .collect()
}

fn list_values(refs: &[PortableFontRef], local: &[Value]) -> Vec<Value> {
    let mut values: Vec<_> = refs
        .iter()
        .filter_map(|r| match r {
            PortableFontRef::Builtin { key } if !custom_id(key) => Some(
                local
                    .iter()
                    .find(|v| native_key(v) == Some(key.as_str()))
                    .cloned()
                    .unwrap_or_else(|| json!(key)),
            ),
            _ => None,
        })
        .collect();
    values.extend(
        local
            .iter()
            .filter(|v| native_key(v).is_some_and(custom_id))
            .cloned(),
    );
    values
}

fn group_members(group: &Value) -> (&'static str, &[Value]) {
    for field in ["fontKeys", "fontIds", "fonts", "members"] {
        if let Some(items) = group[field].as_array() {
            return (field, items);
        }
    }
    ("fontKeys", &[])
}

fn native_lists(db: &Connection, fonts: &mut PortableFontsV1) -> Result<()> {
    for (key, list, limit) in [
        (FAVORITES, &mut fonts.favorites, 1024),
        (RECENTS, &mut fonts.recents, MAX_RECENTS),
    ] {
        if let Some(value) = super::client_setting(db, key)? {
            let items = value
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("invalid font list"))?;
            let mut refs = native_refs(items, limit);
            refs.extend(
                list.iter()
                    .filter(|r| matches!(r, PortableFontRef::Imported { .. }))
                    .take(limit - refs.len())
                    .cloned(),
            );
            *list = refs;
        }
    }
    if let Some(value) = super::client_setting(db, GROUPS)? {
        let groups = value
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("invalid font groups"))?;
        let mut rules = Vec::new();
        let mut seen = HashSet::new();
        for group in groups {
            let Some(name) = group["name"].as_str().filter(|n| valid_label(n)) else {
                continue;
            };
            let faces = native_refs(group_members(group).1, 128);
            if !faces.is_empty() && seen.insert(name) {
                rules.push(FontFamilyRuleV1 {
                    family_name: name.into(),
                    faces,
                });
            }
        }
        for rule in &fonts.family_rules {
            if rule
                .faces
                .iter()
                .any(|r| matches!(r, PortableFontRef::Imported { .. }))
                && seen.insert(&rule.family_name)
            {
                rules.push(rule.clone());
            }
        }
        fonts.family_rules = rules;
    }
    Ok(())
}

fn write_lists(db: &Connection, fonts: &PortableFontsV1) -> Result<()> {
    for (key, refs) in [(FAVORITES, &fonts.favorites), (RECENTS, &fonts.recents)] {
        let current = super::client_setting(db, key)?.unwrap_or_else(|| json!([]));
        let local = current
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("invalid font list"))?;
        let items = Value::Array(list_values(refs, local));
        if current != items {
            super::set_client_setting(db, key, &items)?;
        }
    }
    let current = super::client_setting(db, GROUPS)?.unwrap_or_else(|| json!([]));
    let local = current
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("invalid font groups"))?;
    let mut groups = Vec::new();
    for rule in &fonts.family_rules {
        let mut row = local.iter().find(|v| v["name"].as_str() == Some(&rule.family_name))
            .cloned().unwrap_or_else(|| json!({
                "id": format!("group-{}", &super::assets::sha256(rule.family_name.as_bytes())[..16]),
                "name": rule.family_name,
            }));
        let (field, previous) = group_members(&row);
        let values = list_values(&rule.faces, previous);
        if !values.is_empty() {
            row[field] = Value::Array(values);
            groups.push(row);
        }
    }
    for row in local {
        if !groups.iter().any(|group| group["name"] == row["name"])
            && native_refs(group_members(row).1, 128).is_empty()
        {
            groups.push(row.clone());
        }
    }
    if current != Value::Array(groups.clone()) {
        super::set_client_setting(db, GROUPS, &Value::Array(groups))?;
    }
    Ok(())
}

pub(super) fn has_explicit_lists(db: &Connection) -> Result<bool> {
    use super::journal::ExtensionEntityKind::{FontFamilyRules, FontFavorites, FontRecents};
    // Clients can seed empty arrays at startup. An empty list is a removal
    // only after the device has captured or received that entity.
    for (key, kind) in [
        (FAVORITES, FontFavorites),
        (RECENTS, FontRecents),
        (GROUPS, FontFamilyRules),
    ] {
        if super::client_setting(db, key)?.is_some_and(|v| v == json!([]))
            && db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ext_local_heads WHERE entity_kind=?1 AND entity_id='default')",
                [serde_json::to_string(&kind)?], |r| r.get::<_, bool>(0),
            )? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn sparse_typography(db: &Connection) -> Result<Option<Value>> {
    if !db.table_exists(None, "preferences")? {
        return Ok(None);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT value_json FROM preferences WHERE scope_key='device' AND target_kind='global'
         AND target_id='reader' AND key='typography.v2'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    raw.map(|s| super::decode(&s)).transpose()
}

fn native_preference(db: &Connection) -> Result<Option<PortableFontPreferenceV1>> {
    let data = sparse_typography(db)?.or(super::client_setting(db, "typography.v2")?);
    let data = data.unwrap_or(Value::Null);
    let legacy = super::client_setting(db, "typography")?.unwrap_or(Value::Null);
    let font = &data["font"];
    let Some(key) = font["family"]
        .as_str()
        .or_else(|| legacy["fontKey"].as_str())
        .filter(|k| valid_id(k) && !custom_id(k))
    else {
        return Ok(None);
    };
    let preference = PortableFontPreferenceV1 {
        family: PortableFontRef::Builtin { key: key.into() },
        weight: font["weight"].as_u64().unwrap_or(400).try_into()?,
        visual_scale: font["visualScale"].as_f64().unwrap_or(1.0) as f32,
        publisher_mode: font["publisherMode"].as_str().unwrap_or("smart").into(),
    };
    preference.validate()?;
    Ok(Some(preference.normalized()))
}

fn merge_font(mut local: Value, preference: &PortableFontPreferenceV1) -> Result<Value> {
    ensure!(
        local["version"] == 2 && (local["font"].is_null() || local["font"].is_object()),
        "invalid typography"
    );
    if let PortableFontRef::Builtin { key } = &preference.family
        && !local["font"]["family"].as_str().is_some_and(custom_id)
        && matches!(
            key.as_str(),
            "default"
                | "genryumin"
                | "fangsong"
                | "wenkai"
                | "sans"
                | "rounded"
                | "system_sans"
                | "system_serif"
        )
    {
        local["font"]["family"] = json!(key);
    }
    local["font"]["weight"] = json!(preference.weight);
    // Serialize at the precision expected by the typography validator.
    local["font"]["visualScale"] =
        json!((f64::from(preference.visual_scale) * 20.0).round() / 20.0);
    local["font"]["publisherMode"] = json!(preference.publisher_mode);
    Ok(local)
}

fn clear_portable_font(data: &mut Value) {
    let Some(font) = data.get_mut("font").and_then(Value::as_object_mut) else {
        return;
    };
    if !font
        .get("family")
        .and_then(Value::as_str)
        .is_some_and(custom_id)
    {
        font.remove("family");
    }
    for key in ["weight", "publisherMode", "visualScale"] {
        font.remove(key);
    }
    if font.is_empty() {
        if let Some(fields) = data.as_object_mut() {
            fields.remove("font");
        }
    }
}

fn synced_list_entry(value: &Value) -> bool {
    native_key(value).is_some_and(|key| valid_id(key) && !custom_id(key))
}

fn clear_synced_refs(db: &Connection, key: &str) -> Result<()> {
    if let Some(current) = super::client_setting(db, key)? {
        let items = current
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("invalid font list"))?;
        let remaining: Vec<Value> = items
            .iter()
            .filter(|value| !synced_list_entry(value))
            .cloned()
            .collect();
        if remaining.is_empty() {
            super::delete_setting(db, key)?;
        } else if remaining.len() != items.len() {
            super::set_client_setting(db, key, &Value::Array(remaining))?;
        }
    }
    Ok(())
}

fn clear_synced_groups(db: &Connection) -> Result<()> {
    if let Some(current) = super::client_setting(db, GROUPS)? {
        let groups = current
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("invalid font groups"))?;
        let mut remaining = Vec::new();
        let mut changed = false;
        for group in groups {
            let (field, members) = group_members(group);
            if !members.iter().any(synced_list_entry) {
                remaining.push(group.clone());
                continue;
            }
            changed = true;
            let kept: Vec<Value> = members
                .iter()
                .filter(|value| !synced_list_entry(value))
                .cloned()
                .collect();
            if kept.is_empty() {
                continue;
            }
            let mut updated = group.clone();
            if updated.get(field).is_some() {
                updated[field] = Value::Array(kept);
                remaining.push(updated);
            } else {
                remaining.push(group.clone());
            }
        }
        if changed {
            if remaining.is_empty() {
                super::delete_setting(db, GROUPS)?;
            } else {
                super::set_client_setting(db, GROUPS, &Value::Array(remaining))?;
            }
        }
    }
    Ok(())
}

/// Remove only sync-owned members from native font lists/mirrors; local
/// custom fonts and local-only groups/members stay on the device.
pub(super) fn remove_synced_list(
    db: &Connection,
    kind: super::journal::ExtensionEntityKind,
) -> Result<()> {
    use super::journal::ExtensionEntityKind::*;
    match kind {
        FontFavorites => {
            db.execute("DELETE FROM font_favorites", [])?;
            clear_synced_refs(db, FAVORITES)?;
        }
        FontRecents => {
            db.execute("DELETE FROM font_recents", [])?;
            clear_synced_refs(db, RECENTS)?;
        }
        FontFamilyRules => {
            db.execute("DELETE FROM font_family_rules", [])?;
            clear_synced_groups(db)?;
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn remove_preference(db: &Connection) -> Result<()> {
    db.execute("DELETE FROM font_preferences", [])?;
    if let Some(mut data) = super::client_setting(db, "typography")? {
        if let Some(fields) = data.as_object_mut() {
            if !fields
                .get("fontKey")
                .and_then(Value::as_str)
                .is_some_and(custom_id)
            {
                fields.remove("fontKey");
            }
            if let Some(nested) = fields.get_mut("typographyV2") {
                clear_portable_font(nested);
            }
        }
        super::set_client_setting(db, "typography", &data)?;
    }
    if let Some(mut data) = super::client_setting(db, "typography.v2")? {
        clear_portable_font(&mut data);
        super::set_client_setting(db, "typography.v2", &data)?;
    }
    if let Some(mut data) = sparse_typography(db)? {
        let before = data.clone();
        clear_portable_font(&mut data);
        if before != data {
            db.execute(
                "UPDATE preferences SET value_json=?1, revision=revision+1
                 WHERE scope_key='device' AND target_kind='global'
                 AND target_id='reader' AND key='typography.v2'",
                [data.to_string()],
            )?;
        }
    }
    Ok(())
}

fn write_preference(db: &Connection, p: &PortableFontPreferenceV1) -> Result<()> {
    let setting =
        super::client_setting(db, "typography.v2")?.unwrap_or_else(|| json!({"version":2}));
    let sparse = sparse_typography(db)?.unwrap_or_else(|| setting.clone());
    let merged = merge_font(setting, p)?;
    super::set_client_setting(db, "typography.v2", &merged)?;
    if let Some(mut legacy) = super::client_setting(db, "typography")?
        && legacy["fontKey"]
            .as_str()
            .is_some_and(|key| !custom_id(key))
        && let PortableFontRef::Builtin { key } = &p.family
        && merged["font"]["family"].as_str() == Some(key.as_str())
    {
        legacy["fontKey"] = json!(key);
        super::set_client_setting(db, "typography", &legacy)?;
    }
    if db.table_exists(None, "preferences")? {
        db.execute(
            "INSERT INTO preferences(scope_key,target_kind,target_id,key,value_json)
             VALUES('device','global','reader','typography.v2',?1)
             ON CONFLICT(scope_key,target_kind,target_id,key) DO UPDATE SET
             value_json=excluded.value_json,revision=preferences.revision+1
             WHERE preferences.value_json<>excluded.value_json",
            [merge_font(sparse, p)?.to_string()],
        )?;
    }
    Ok(())
}

pub fn apply_font_preference(db: &Connection, preference: &PortableFontPreferenceV1) -> Result<()> {
    preference.validate()?;
    ensure_schema(db)?;
    super::atomic(db, || {
        write_preference(db, &preference.normalized())?;
        db.execute(
            "INSERT INTO font_preferences(singleton,preference_json) VALUES (1,?1)
         ON CONFLICT(singleton) DO UPDATE SET preference_json=excluded.preference_json",
            [serde_json::to_string(&preference.normalized())?],
        )?;
        Ok(())
    })
}

pub(super) fn apply(db: &Connection, fonts: &PortableFontsV1) -> Result<()> {
    fonts.validate()?;
    write_lists(db, fonts)?;
    if let Some(p) = &fonts.preference {
        apply_font_preference(db, p)?;
    }
    for face in &fonts.faces {
        db.execute(
            "INSERT INTO font_catalog(content_digest,face_index,face_json) VALUES (?1,?2,?3)
             ON CONFLICT(content_digest,face_index) DO UPDATE SET face_json=excluded.face_json",
            params![
                face.content_digest,
                face.face_index,
                serde_json::to_string(face)?
            ],
        )?;
    }
    for (table, families) in [
        ("font_favorites", &fonts.favorites),
        ("font_recents", &fonts.recents),
    ] {
        db.execute(&format!("DELETE FROM {table}"), [])?;
        let mut insert = db.prepare(&format!(
            "INSERT INTO {table}(family_json,sort_order) VALUES (?1,?2)"
        ))?;
        for (order, family) in families.iter().enumerate() {
            insert.execute(params![serde_json::to_string(family)?, order as i64])?;
        }
    }
    db.execute("DELETE FROM font_family_rules", [])?;
    for rule in &fonts.family_rules {
        db.execute(
            "INSERT INTO font_family_rules(family_name,rule_json) VALUES (?1,?2)",
            params![rule.family_name, serde_json::to_string(rule)?],
        )?;
    }
    Ok(())
}

pub fn export_fonts(db: &Connection) -> Result<PortableFontsV1> {
    ensure_schema(db)?;
    let mut fonts = PortableFontsV1 {
        preference: super::json_rows(db, "SELECT preference_json FROM font_preferences")?.pop(),
        faces: super::json_rows(
            db,
            "SELECT face_json FROM font_catalog ORDER BY content_digest,face_index",
        )?,
        favorites: super::json_rows(
            db,
            "SELECT family_json FROM font_favorites ORDER BY sort_order",
        )?,
        recents: super::json_rows(
            db,
            "SELECT family_json FROM font_recents ORDER BY sort_order LIMIT 30",
        )?,
        family_rules: super::json_rows(
            db,
            "SELECT rule_json FROM font_family_rules ORDER BY family_name",
        )?,
    };
    native_lists(db, &mut fonts)?;
    fonts.preference = native_preference(db)?.or(fonts.preference);
    fonts.validate()?;
    fonts.preference = fonts.preference.map(|p| p.normalized());
    Ok(fonts)
}
