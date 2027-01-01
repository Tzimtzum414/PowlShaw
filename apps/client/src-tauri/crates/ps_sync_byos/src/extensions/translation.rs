use anyhow::{Result, ensure};
use reqwest::Url;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

use super::{schema::ensure_schema, valid_id, valid_label};

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PortableProxyPreference {
    #[default]
    System,
    Direct,
    #[serde(alias = "followApp", alias = "inherit", alias = "auto")]
    FollowApp,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProxyIntent {
    #[serde(default, alias = "proxyMode")]
    mode: Option<String>,
    #[serde(default, alias = "proxyUrl")]
    url: Option<String>,
    #[serde(default)]
    inherit_from_updater: Option<bool>,
    #[serde(default)]
    weak_network_mode: bool,
}

// Local routing data has no Serialize implementation. Custom addresses never
// enter the portable DTO, even when a profile is exported without the client.
pub enum RuntimeProxy {
    Inherit,
    Direct(bool),
    System(bool),
    Custom(String, bool),
}

impl RuntimeProxy {
    pub fn parse(value: &Value) -> Result<Self> {
        let invalid = || anyhow::anyhow!("invalid_proxy");
        let intent: ProxyIntent = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
        let inherit = intent.inherit_from_updater;
        let weak = intent.weak_network_mode;
        let mode = intent
            .mode
            .as_deref()
            .or_else(|| (inherit == Some(true)).then_some("inherit"));
        match (mode, intent.url) {
            (
                Some(
                    "inherit"
                    | "inheritFromUpdater"
                    | "inherit_from_updater"
                    | "followApp"
                    | "follow_app"
                    | "auto",
                ),
                None,
            ) if inherit != Some(false) && !weak => Ok(Self::Inherit),
            _ if inherit == Some(true) => Err(invalid()),
            (Some("direct"), None) => Ok(Self::Direct(weak)),
            (Some("system"), None) => Ok(Self::System(weak)),
            (Some("custom"), Some(url)) if !url.is_empty() => Ok(Self::Custom(url, weak)),
            _ => Err(invalid()),
        }
    }
}

impl PortableProxyPreference {
    pub fn from_runtime(value: &Value) -> Result<Self> {
        // Older staged rows already contain the wire enum.
        if value.is_string() {
            return serde_json::from_value(value.clone())
                .map_err(|_| anyhow::anyhow!("invalid_proxy"));
        }
        if value.is_null() {
            return Ok(Self::default());
        }
        Ok(match RuntimeProxy::parse(value)? {
            RuntimeProxy::System(_) => Self::System,
            RuntimeProxy::Direct(_) => Self::Direct,
            RuntimeProxy::Inherit | RuntimeProxy::Custom(..) => Self::FollowApp,
        })
    }

    pub fn runtime(self) -> Value {
        match self {
            Self::System => json!({"mode":"system"}),
            Self::Direct => json!({"mode":"direct"}),
            Self::FollowApp => json!({"inheritFromUpdater":true}),
        }
    }
}

// Check decoded text as well as URL structure. Only constant errors leave this
// boundary, including when serde rejects an unknown field containing user data.
pub fn portable_text(text: &str) -> bool {
    let Ok(decoded) = percent_encoding::percent_decode_str(text).decode_utf8() else {
        return false;
    };
    let lower = decoded.to_ascii_lowercase();
    let compact: String = lower
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '_' | '"' | '\''))
        .collect();
    !lower.contains(['@', '\0', '\\'])
        && (!lower.contains("://") || text.to_ascii_lowercase().starts_with("https://"))
        && !lower
            .as_bytes()
            .windows(3)
            .any(|w| w[0] == b'%' && w[1..].iter().all(u8::is_ascii_hexdigit))
        && !lower
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .any(|part| {
                part.starts_with("sk-")
                    || part.starts_with("ghp_")
                    || (part.starts_with("aiza") && part.len() >= 20)
            })
        && !lower.split_whitespace().any(|word| {
            word.starts_with('/')
                || word.starts_with("~/")
                || word.starts_with("../")
                || word.as_bytes().get(1..3) == Some(b":/")
                || (word.contains("://") && word.contains(['?', '#']))
        })
        && ![
            "apikey",
            "authorization",
            "bearer",
            "accesstoken",
            "refreshtoken",
            "authtoken",
            "credential",
            "password",
            "clientsecret",
            "privatekey",
            "secret=",
            "secret:",
            "token=",
            "token:",
            "key=",
            "key:",
            "cookie:",
            "cookie=",
            "passwd=",
            "passwd:",
            "pwd=",
            "pwd:",
            "auth=",
            "auth:",
            "file://",
        ]
        .iter()
        .any(|marker| compact.contains(*marker))
}

fn public_service(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    if url.scheme() != "https"
        || !host.contains('.')
        || host.contains(':')
        || [
            "localhost",
            "local",
            "internal",
            "lan",
            "home",
            "localdomain",
            "home.arpa",
        ]
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
    {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        let [a, b, _, _] = ip.octets();
        return !(ip.is_private()
            || ip.is_loopback()
            || ip.is_link_local()
            || ip.is_documentation()
            || a == 0
            || a >= 224
            || (a == 100 && (64..=127).contains(&b))
            || (a == 198 && matches!(b, 18 | 19)));
    }
    true
}

pub fn portable_endpoint(value: &str) -> bool {
    portable_text(value) && endpoint(value).is_ok_and(|url| public_service(&url))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableTranslationProfileV1 {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub protocol: String,
    pub preset_id: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub temperature: f64,
    #[serde(default = "default_concurrency")]
    pub concurrency: u8,
    pub target_language: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub allow_local: bool,
    #[serde(default)]
    pub proxy: PortableProxyPreference,
}

fn default_enabled() -> bool {
    true
}

fn default_concurrency() -> u8 {
    if cfg!(any(target_os = "ios", target_os = "android")) {
        2
    } else {
        3
    }
}

fn valid_language(s: &str) -> bool {
    (2..=20).contains(&s.len())
        && s.split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphabetic()))
}

fn valid_profile_id(id: &str) -> bool {
    valid_id(id) && id.len() <= 96 && !id.contains('.')
}

/// Check the raw authority too. URL normalization can discard empty userinfo.
pub(super) fn endpoint(value: &str) -> Result<Url> {
    let invalid = || anyhow::anyhow!("invalid translation endpoint");
    let authority = value
        .split_once("://")
        .ok_or_else(invalid)?
        .1
        .split('/')
        .next()
        .unwrap_or("");
    ensure!(
        value.len() <= 2048
            && !authority.is_empty()
            && !authority.contains(['@', '%'])
            && !value.contains(['?', '#', '\\'])
            && !value.chars().any(char::is_whitespace)
            && !value.chars().any(char::is_control),
        "invalid translation endpoint"
    );
    let parsed = Url::parse(value).map_err(|_| invalid())?;
    ensure!(
        matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some()
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none(),
        "invalid translation endpoint"
    );
    let path = percent_encoding::percent_decode_str(parsed.path())
        .decode_utf8()
        .map_err(|_| invalid())?
        .to_ascii_lowercase();
    ensure!(
        !path.contains(['?', '#', '@', '=', '%', ';', '\\'])
            && ![
                "api-key",
                "api_key",
                "apikey",
                "access_token",
                "authorization",
                "bearer "
            ]
            .iter()
            .any(|marker| path.contains(*marker)),
        "invalid translation endpoint"
    );
    Ok(parsed)
}

impl PortableTranslationProfileV1 {
    fn runtime_config(&self) -> Result<Value> {
        let mut value = serde_json::to_value(self)?;
        value["proxy"] = self.proxy.runtime();
        Ok(value)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            valid_profile_id(&self.id)
                && !self.allow_local
                && portable_endpoint(&self.base_url)
                && portable_text(&self.model)
                && portable_text(&self.system_prompt)
                && !self.system_prompt.contains("://")
                && !self.model.contains("://")
                && (self.name.is_empty() || valid_label(&self.name))
                && matches!(
                    self.protocol.as_str(),
                    "openai" | "openai-compatible" | "gemini" | "anthropic" | "deepl"
                )
                && self.preset_id.as_deref().is_none_or(valid_id)
                && (self.protocol == "deepl" || !self.model.trim().is_empty())
                && self.model.len() <= 256
                && !self.model.chars().any(char::is_control)
                && self.system_prompt.len() <= 64 * 1024
                && (0.0..=2.0).contains(&self.temperature)
                && (1..=4).contains(&self.concurrency)
                && valid_language(&self.target_language),
            "invalid translation profile"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableTranslationSelectionV1 {
    pub profile_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableBookTranslationV1 {
    pub book_id: String,
    pub mode: String,
    pub profile_id: Option<String>,
    pub target_language: Option<String>,
}

impl PortableTranslationSelectionV1 {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.profile_id.as_deref().is_none_or(valid_profile_id),
            "invalid profile selection"
        );
        Ok(())
    }
}

impl PortableBookTranslationV1 {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            valid_id(&self.book_id)
                && self.profile_id.as_deref().is_none_or(valid_profile_id)
                && matches!(self.mode.as_str(), "off" | "bilingual" | "translation_only")
                && self.target_language.as_deref().is_none_or(valid_language),
            "invalid book translation"
        );
        Ok(())
    }
}

/// Read-only capability. The extension importer cannot fetch or write key material.
pub trait KeyStore {
    fn has_local_key(&self, slot: &str) -> bool;
}

impl<F: Fn(&str) -> bool> KeyStore for F {
    fn has_local_key(&self, slot: &str) -> bool {
        self(slot)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProfileState {
    LocalKeyPreserved,
    NeedsLocalSetup,
}

/// Keep remote settings inactive even when this device has a key under the same
/// profile ID. Activating an endpoint requires a separate local confirmation.
pub fn apply_portable_profile(
    db: &Connection,
    profile: &PortableTranslationProfileV1,
    local_keys: &mut impl KeyStore,
) -> Result<ProfileState> {
    profile.validate()?;
    ensure_schema(db)?;
    super::atomic(db, || stage_profile(db, profile))?;
    let slot = format!(
        "translation-{}-{}",
        profile.id,
        super::assets::sha256(profile.base_url.as_bytes())
    );
    Ok(if local_keys.has_local_key(&slot) {
        ProfileState::LocalKeyPreserved
    } else {
        ProfileState::NeedsLocalSetup
    })
}

fn staged_profile(db: &Connection, id: &str) -> Result<Option<PortableTranslationProfileV1>> {
    use rusqlite::OptionalExtension;
    if !db.table_exists(None, "translation_extension_profiles")? {
        return Ok(None);
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT profile_json FROM translation_extension_profiles
             WHERE entity_kind='translation.profile.v1' AND entity_id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    raw.as_deref()
        .map(super::decode::<PortableTranslationProfileV1>)
        .transpose()
}

fn is_synced_profile_head(
    db: &Connection,
    id: &str,
    profile: &PortableTranslationProfileV1,
) -> Result<bool> {
    use rusqlite::OptionalExtension;
    if !db.table_exists(None, "ext_local_heads")? {
        return Ok(false);
    }
    let kind = serde_json::to_string(&super::journal::ExtensionEntityKind::TranslationProfile)?;
    let digest =
        super::assets::sha256(serde_json::to_string(&serde_json::to_value(profile)?)?.as_bytes());
    let stored: Option<String> = db
        .query_row(
            "SELECT payload_digest FROM ext_local_heads
             WHERE entity_kind=?1 AND entity_id=?2",
            params![kind, id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(stored.as_deref() == Some(digest.as_str()))
}

pub(super) fn stage_profile(db: &Connection, profile: &PortableTranslationProfileV1) -> Result<()> {
    use rusqlite::OptionalExtension;
    let previous = staged_profile(db, &profile.id)?;
    store(db, "translation.profile.v1", &profile.id, profile)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS ext_staged_profiles (
        entity_id TEXT PRIMARY KEY
    );",
    )?;
    db.execute(
        "INSERT OR IGNORE INTO ext_staged_profiles(entity_id) VALUES (?1)",
        [&profile.id],
    )?;
    // New profiles can be listed without becoming active. Update a native row
    // only when it is still an unmodified mirror of the previous staged copy
    // on the same service; local edits and conflicting endpoints stay intact.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS translation_profiles(
        id TEXT PRIMARY KEY,config TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0) STRICT;",
    )?;
    let runtime = profile.runtime_config()?.to_string();
    let existing: Option<String> = db
        .query_row(
            "SELECT config FROM translation_profiles WHERE id=?1",
            [&profile.id],
            |row| row.get(0),
        )
        .optional()?;
    match existing {
        None => {
            db.execute(
                "INSERT INTO translation_profiles(id,config,active) VALUES (?1,?2,0)",
                params![profile.id, runtime],
            )?;
        }
        Some(current) => {
            let mirror = previous.as_ref().is_some_and(|old| {
                old.base_url == profile.base_url
                    && old.protocol == profile.protocol
                    && portable_profile_from_runtime(&profile.id, &current)
                        .is_ok_and(|native| &native == old)
                    && is_synced_profile_head(db, &profile.id, old).unwrap_or(false)
            });
            if mirror {
                db.execute(
                    "UPDATE translation_profiles SET config=?2 WHERE id=?1",
                    params![profile.id, runtime],
                )?;
            }
        }
    }
    Ok(())
}

pub(super) fn store<T: Serialize>(db: &Connection, kind: &str, id: &str, value: &T) -> Result<()> {
    db.execute(
        "INSERT INTO translation_extension_profiles(entity_kind,entity_id,profile_json)
         VALUES (?1,?2,?3) ON CONFLICT(entity_kind,entity_id)
         DO UPDATE SET profile_json=excluded.profile_json",
        params![kind, id, serde_json::to_string(value)?],
    )?;
    Ok(())
}

pub(super) fn stored<T: serde::de::DeserializeOwned>(
    db: &Connection,
    kind: &str,
) -> Result<Vec<T>> {
    let mut query = db.prepare(
        "SELECT profile_json FROM translation_extension_profiles
         WHERE entity_kind=?1 ORDER BY entity_id",
    )?;
    let rows = query.query_map([kind], |row| row.get::<_, String>(0))?;
    rows.map(|row| super::decode(&row?)).collect()
}

pub(super) fn forget_selection(db: &Connection, id: &str) -> Result<()> {
    if stored::<PortableTranslationSelectionV1>(db, "translation.selection.v1")?
        .iter()
        .any(|s| s.profile_id.as_deref() == Some(id))
    {
        db.execute(
            "DELETE FROM translation_extension_profiles WHERE entity_kind='translation.selection.v1'
             AND entity_id='default'", [],
        )?;
    }
    Ok(())
}

/// Called in the editor's transaction. A local deletion or an explicit change
/// of service supersedes the staged copy, without touching the key store.
pub fn forget_staged_profile(db: &Connection, id: &str, deleted: bool) -> Result<()> {
    if db.table_exists(None, "translation_extension_profiles")? {
        db.execute(
            "DELETE FROM translation_extension_profiles
                    WHERE entity_kind='translation.profile.v1' AND entity_id=?1",
            [id],
        )?;
        if db.table_exists(None, "ext_staged_profiles")? {
            db.execute("DELETE FROM ext_staged_profiles WHERE entity_id=?1", [id])?;
        }
        if deleted {
            forget_selection(db, id)?;
        }
    }
    Ok(())
}

/// Delete a native profile only when it is still the synced mirror of the
/// staged row. A local endpoint or local edit survives a remote tombstone.
pub(super) fn remove_synced_profile(db: &Connection, id: &str) -> Result<()> {
    use rusqlite::OptionalExtension;
    let Some(staged) = staged_profile(db, id)? else {
        return Ok(());
    };
    if !db.table_exists(None, "translation_profiles")? {
        return Ok(());
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT config FROM translation_profiles WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    if raw.is_some_and(|config| {
        portable_profile_from_runtime(id, &config).is_ok_and(|native| native == staged)
    }) {
        db.execute("DELETE FROM translation_profiles WHERE id=?1", [id])?;
    }
    Ok(())
}

/// Clear only active selections whose native profile is a synced mirror;
/// local-only selections and conflicting local endpoints stay active.
pub(super) fn clear_synced_selection(db: &Connection) -> Result<()> {
    if !db.table_exists(None, "translation_profiles")?
        || !db.table_exists(None, "translation_extension_profiles")?
    {
        return Ok(());
    }
    let mut q =
        db.prepare("SELECT id,config FROM translation_profiles WHERE active=1 ORDER BY id")?;
    let active: Vec<(String, String)> = q
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    drop(q);
    for (id, config) in active {
        let Some(staged) = staged_profile(db, &id)? else {
            continue;
        };
        if portable_profile_from_runtime(&id, &config).is_ok_and(|native| native == staged) {
            db.execute(
                "UPDATE translation_profiles SET active=0 WHERE id=?1 AND active=1",
                [&id],
            )?;
        }
    }
    Ok(())
}

/// Remove a synced book setting only if the native row still matches the
/// staged value; a locally edited setting remains on the device.
pub(super) fn remove_synced_book(db: &Connection, id: &str) -> Result<()> {
    use rusqlite::OptionalExtension;
    if !db.table_exists(None, "translation_extension_profiles")?
        || !db.table_exists(None, "translation_book_settings")?
    {
        return Ok(());
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT profile_json FROM translation_extension_profiles
             WHERE entity_kind='translation.book.v1' AND entity_id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(staged) = raw
        .as_deref()
        .map(super::decode::<PortableBookTranslationV1>)
        .transpose()?
    else {
        return Ok(());
    };
    let native: Option<(String, String)> = db
        .query_row(
            "SELECT mode,target_lang FROM translation_book_settings WHERE book_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let expected_target = staged.target_language.as_deref().unwrap_or("zh-CN");
    if native.is_some_and(|(mode, target)| mode == staged.mode && target == expected_target) {
        db.execute(
            "DELETE FROM translation_book_settings WHERE book_id=?1",
            [id],
        )?;
    }
    Ok(())
}

pub fn export_portable_profiles(db: &Connection) -> Result<Vec<PortableTranslationProfileV1>> {
    profiles(db, false)
}

pub(super) fn snapshot_profiles(db: &Connection) -> Result<Vec<PortableTranslationProfileV1>> {
    profiles(db, true)
}

fn portable_profile_from_runtime(id: &str, data: &str) -> Result<PortableTranslationProfileV1> {
    let mut config: Value = super::decode(data)?;
    let proxy = PortableProxyPreference::from_runtime(&config["proxy"])?;
    if let Some(obj) = config.as_object_mut() {
        obj.insert("proxy".into(), serde_json::to_value(proxy)?);
        for field in ["hasApiKey", "hasKey", "has_api_key", "active"] {
            obj.remove(field);
        }
    }
    let profile: PortableTranslationProfileV1 = serde_json::from_value(config)
        .map_err(|_| anyhow::anyhow!("invalid translation profile"))?;
    ensure!(id == profile.id, "profile id mismatch");
    Ok(profile)
}

/// Mirror a locally saved native profile into the portable staging row.
/// Non-portable or malformed local profiles stay local and drop any stale stage.
pub fn remember_local_profile(db: &Connection, config: &Value) -> Result<()> {
    let Some(id) = config.get("id").and_then(Value::as_str) else {
        return Ok(());
    };
    if !valid_id(id) || !db.table_exists(None, "translation_extension_profiles")? {
        return Ok(());
    }
    let original = config.to_string();
    let portable = portable_profile_from_runtime(id, &original)
        .ok()
        .filter(|profile| profile.validate().is_ok());
    if let Some(profile) = portable {
        store(db, "translation.profile.v1", id, &profile)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS ext_staged_profiles (
            entity_id TEXT PRIMARY KEY
        );",
        )?;
        db.execute(
            "INSERT OR IGNORE INTO ext_staged_profiles(entity_id) VALUES (?1)",
            [id],
        )?;
    } else {
        db.execute(
            "DELETE FROM translation_extension_profiles
             WHERE entity_kind='translation.profile.v1' AND entity_id=?1",
            [id],
        )?;
        if db.table_exists(None, "ext_staged_profiles")? {
            db.execute("DELETE FROM ext_staged_profiles WHERE entity_id=?1", [id])?;
        }
    }
    Ok(())
}

fn profiles(db: &Connection, snapshot: bool) -> Result<Vec<PortableTranslationProfileV1>> {
    ensure_schema(db)?;
    let mut profiles = BTreeMap::new();
    for profile in stored::<PortableTranslationProfileV1>(db, "translation.profile.v1")? {
        if profile.allow_local || !portable_endpoint(&profile.base_url) {
            continue;
        }
        profile.validate()?;
        profiles.insert(profile.id.clone(), profile);
    }
    let mut captured = std::collections::HashSet::new();
    let mut staged_before = std::collections::HashSet::new();
    if snapshot {
        let profile_kind =
            serde_json::to_string(&super::journal::ExtensionEntityKind::TranslationProfile)?;
        for table in ["ext_local_heads", "ext_confirmed_heads"] {
            if db.table_exists(None, table)? {
                let mut q = db.prepare(&format!(
                    "SELECT DISTINCT entity_id FROM {table} WHERE entity_kind=?1"
                ))?;
                let rows = q.query_map([&profile_kind], |row| row.get::<_, String>(0))?;
                for id in rows {
                    captured.insert(id?);
                }
            }
        }
        if db.table_exists(None, "ext_staged_profiles")? {
            let mut q = db.prepare("SELECT entity_id FROM ext_staged_profiles")?;
            let rows = q.query_map([], |row| row.get::<_, String>(0))?;
            for id in rows {
                staged_before.insert(id?);
            }
        }
    }
    if db.table_exists(None, "translation_profiles")? {
        let mut query = db.prepare("SELECT id,config FROM translation_profiles ORDER BY id")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let data: String = row.get(1)?;
            // A previously captured staged profile whose mirror row was removed
            // is a deletion; do not resurrect it from the native table.
            if snapshot
                && !profiles.contains_key(&id)
                && captured.contains(&id)
                && staged_before.contains(&id)
            {
                continue;
            }
            let profile = portable_profile_from_runtime(&id, &data)?;
            // Keep the received version for sync only. The credential selector
            // still reads the native endpoint, never the conflicting service.
            if snapshot
                && profiles.get(&id).is_some_and(|staged| {
                    staged.base_url != profile.base_url || staged.protocol != profile.protocol
                })
            {
                continue;
            }
            if profile.allow_local || !portable_endpoint(&profile.base_url) {
                profiles.remove(&id);
                continue;
            }
            profile.validate()?;
            profiles.insert(id, profile);
        }
    }
    Ok(profiles.into_values().collect())
}

pub(super) fn apply_book(db: &Connection, book: &PortableBookTranslationV1) -> Result<()> {
    store(db, "translation.book.v1", &book.book_id, book)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS translation_book_settings(
        book_id TEXT PRIMARY KEY,mode TEXT NOT NULL,target_lang TEXT NOT NULL) STRICT;",
    )?;
    db.execute(
        "INSERT INTO translation_book_settings(book_id,mode,target_lang)
         VALUES(?1,?2,coalesce(?3,'zh-CN')) ON CONFLICT(book_id) DO UPDATE SET
         mode=excluded.mode,target_lang=coalesce(?3,'zh-CN')",
        params![book.book_id, book.mode, book.target_language],
    )?;
    Ok(())
}

pub(super) fn preferences(
    db: &Connection,
) -> Result<(
    Option<PortableTranslationSelectionV1>,
    Vec<PortableBookTranslationV1>,
)> {
    let mut selection = stored(db, "translation.selection.v1")?.pop();
    if db.table_exists(None, "translation_profiles")? {
        use rusqlite::OptionalExtension;
        let active: Option<String> = db
            .query_row(
                "SELECT id FROM translation_profiles WHERE active=1 ORDER BY id LIMIT 1",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if active.is_some() {
            selection = Some(PortableTranslationSelectionV1 { profile_id: active });
        }
    }
    let mut books = BTreeMap::new();
    for book in stored::<PortableBookTranslationV1>(db, "translation.book.v1")? {
        books.insert(book.book_id.clone(), book);
    }
    if db.table_exists(None, "translation_book_settings")? {
        let mut query =
            db.prepare("SELECT book_id,mode,target_lang FROM translation_book_settings")?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let book_id: String = row.get(0)?;
            let mode: String = row.get(1)?;
            let target_lang: String = row.get(2)?;
            let existing = books.get(&book_id);
            let profile_id = existing.and_then(|b| b.profile_id.clone());
            let target_language = match existing {
                Some(book) if book.target_language.is_none() && target_lang == "zh-CN" => None,
                _ => Some(target_lang),
            };
            books.insert(
                book_id.clone(),
                PortableBookTranslationV1 {
                    book_id,
                    profile_id,
                    mode,
                    target_language,
                },
            );
        }
    }
    let excluded = super::excluded_books(db)?;
    books.retain(|id, _| !excluded.contains(id));
    Ok((selection, books.into_values().collect()))
}
