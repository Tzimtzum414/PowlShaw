use super::*;
use ps_sync_byos::extensions::translation::{
    PortableProxyPreference, portable_endpoint, portable_text,
};
pub(super) fn schema(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS translation_profiles(id TEXT PRIMARY KEY,config TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 0) STRICT;
        CREATE TABLE IF NOT EXISTS translation_book_settings(book_id TEXT PRIMARY KEY,mode TEXT NOT NULL,target_lang TEXT NOT NULL) STRICT;")?;
    Ok(())
}
pub fn save_profile(
    db: &Connection,
    store: &mut impl KeyStore,
    p: &Profile,
    api_key: Option<&str>,
) -> Result<()> {
    p.endpoint()?;
    provider::proxy_intent(p)?;
    let tx = db.unchecked_transaction()?;
    let old: Option<String> = tx
        .query_row(
            "SELECT config FROM translation_profiles WHERE id=?",
            [&p.id],
            |r| r.get(0),
        )
        .optional()?;
    let old = old
        .map(|v| serde_json::from_str::<Profile>(&v))
        .transpose()?;
    if old
        .as_ref()
        .is_some_and(|prev| prev.base_url != p.base_url || prev.protocol != p.protocol)
    {
        ps_sync_byos::extensions::translation::forget_staged_profile(&tx, &p.id, false)?;
    }
    tx.execute("INSERT INTO translation_profiles(id,config,active) VALUES(?,?,NOT EXISTS(SELECT 1 FROM translation_profiles)) ON CONFLICT(id) DO UPDATE SET config=excluded.config",params![p.id,serde_json::to_string(p)?])?;
    ps_sync_byos::extensions::translation::remember_local_profile(&tx, &serde_json::to_value(p)?)?;
    let migrated = if api_key.is_none()
        && let Some(prev) = &old
        && prev.slot() != p.slot()
        && prev.same_origin(p)
    {
        store
            .get(&prev.slot())
            .map_err(|_| anyhow!("keystore_error"))?
    } else {
        None
    };
    if let Some(key) = api_key.or(migrated.as_deref()) {
        let res = if key.is_empty() {
            store.remove(&p.slot())
        } else {
            store.set(&p.slot(), key)
        };
        res.map_err(|_| anyhow!("keystore_error"))?;
    }
    tx.commit()?;
    if let Some(previous) = old
        && previous.slot() != p.slot()
        && store
            .get(&previous.slot())
            .map_err(|_| anyhow!("keystore_error"))?
            .is_some()
    {
        store
            .remove(&previous.slot())
            .map_err(|_| anyhow!("keystore_error"))?;
    }
    Ok(())
}
pub fn delete_profile(db: &Connection, store: &mut impl KeyStore, id: &str) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let raw: String = tx
        .query_row(
            "SELECT config FROM translation_profiles WHERE id=?",
            [id],
            |r| r.get(0),
        )
        .optional()?
        .context("profile_not_found")?;
    let p: Profile = serde_json::from_str(&raw)?;
    tx.execute("DELETE FROM translation_profiles WHERE id=?", [id])?;
    ps_sync_byos::extensions::translation::forget_staged_profile(&tx, id, true)?;
    // Removing an active profile must not silently confirm a staged endpoint.
    if store
        .get(&p.slot())
        .map_err(|_| anyhow!("keystore_error"))?
        .is_some()
    {
        store
            .remove(&p.slot())
            .map_err(|_| anyhow!("keystore_error"))?;
    }
    tx.commit()?;
    Ok(())
}
pub fn select_profile(db: &Connection, id: &str) -> Result<()> {
    ensure!(db.execute("UPDATE translation_profiles SET active=(id=?1) WHERE EXISTS(SELECT 1 FROM translation_profiles WHERE id=?1)",[id])?>0,"profile_not_found");
    Ok(())
}
pub fn profiles(db: &Connection, store: &impl KeyStore) -> Result<Vec<Value>> {
    let mut q = db.prepare("SELECT config,active FROM translation_profiles ORDER BY id")?;
    let mut rows = q.query([])?;
    let mut result = vec![];
    while let Some(row) = rows.next()? {
        let profile: Profile = serde_json::from_str(&row.get::<_, String>(0)?)?;
        let mut value = serde_json::to_value(&profile)?;
        value["active"] = json!(row.get::<_, bool>(1)?);
        value["hasApiKey"] = json!(
            store
                .get(&profile.slot())
                .map_err(|_| anyhow!("keystore_error"))?
                .is_some_and(|key| !key.is_empty())
        );
        result.push(value);
    }
    Ok(result)
}
pub fn set_book(db: &Connection, id: &str, mode: &str, target: &str) -> Result<()> {
    ensure!(
        matches!(mode, "off" | "bilingual" | "translation_only") && valid_language(target),
        "invalid_settings"
    );
    db.execute(
        "INSERT OR REPLACE INTO translation_book_settings(book_id,mode,target_lang) VALUES(?,?,?)",
        params![id, mode, target],
    )?;
    Ok(())
}
pub fn book(db: &Connection, id: &str) -> Result<Option<(String, String)>> {
    Ok(db
        .query_row(
            "SELECT mode,target_lang FROM translation_book_settings WHERE book_id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

fn enabled() -> bool {
    true
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableTranslationProfileV1 {
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub temperature: f32,
    #[serde(default = "provider::concurrency")]
    pub concurrency: usize,
    pub target_language: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub allow_local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy: Option<Value>,
}

impl PortableTranslationProfileV1 {
    fn checked(&self) -> Result<Profile> {
        ensure!(
            self.enabled
                && !self.allow_local
                && portable_endpoint(&self.base_url)
                && !self.system_prompt.contains("://")
                && !self.model.contains("://")
                && !self.name.contains(['/', ':', '%'])
                && self.name.len() <= 512
                && self.base_url.len() <= 2048
                && self.system_prompt.len() <= 32768
                && self.model.len() <= 512
                && self
                    .preset_id
                    .as_ref()
                    .is_none_or(|s| s.len() <= 96 && portable_text(s))
                && [
                    &self.id,
                    &self.name,
                    &self.model,
                    &self.base_url,
                    &self.system_prompt
                ]
                .into_iter()
                .all(|s| portable_text(s))
                && !self.base_url.chars().any(char::is_whitespace)
                && self.base_url.contains("://"),
            "invalid_portable_profile"
        );
        let p = Profile {
            id: self.id.clone(),
            name: self.name.clone(),
            protocol: self.protocol.clone(),
            preset_id: self.preset_id.clone(),
            base_url: self.base_url.clone(),
            model: self.model.clone(),
            system_prompt: self.system_prompt.clone(),
            temperature: self.temperature,
            concurrency: self.concurrency,
            target_language: self.target_language.clone(),
            allow_local: self.allow_local,
            proxy: self
                .proxy
                .as_ref()
                .map(|value| {
                    ensure!(
                        value.get("url").is_none() && value.get("proxyUrl").is_none(),
                        "invalid_proxy"
                    );
                    Ok::<_, anyhow::Error>(PortableProxyPreference::from_runtime(value)?.runtime())
                })
                .transpose()?,
        };
        p.endpoint()?;
        provider::proxy_intent(&p)?;
        Ok(p)
    }
}

pub fn export_portable_profiles(db: &Connection) -> Result<Vec<PortableTranslationProfileV1>> {
    let mut q = db.prepare("SELECT id,config FROM translation_profiles ORDER BY id")?;
    let mut rows = q.query([])?;
    let mut profiles = Vec::new();
    while let Some(row) = rows.next()? {
        let raw: String = row.get(1)?;
        let mut p: PortableTranslationProfileV1 =
            serde_json::from_str(&raw).map_err(|_| anyhow!("invalid_portable_profile"))?;
        ensure!(p.id == row.get::<_, String>(0)?, "invalid_portable_profile");
        if p.allow_local || !portable_endpoint(&p.base_url) {
            continue;
        }
        if let Some(value) = p.proxy.as_ref() {
            p.proxy = Some(PortableProxyPreference::from_runtime(value)?.runtime());
        }
        p.checked()?;
        profiles.push(p);
    }
    Ok(profiles)
}

pub fn export_active_profile_id(db: &Connection) -> Result<Option<String>> {
    let id: Option<String> = db
        .query_row(
            "SELECT id FROM translation_profiles WHERE active=1 ORDER BY id LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    ensure!(id.as_deref().is_none_or(portable_text), "invalid_profile");
    Ok(id)
}

pub fn apply_portable_profile(
    db: &Connection,
    store: &mut impl KeyStore,
    profile: &PortableTranslationProfileV1,
) -> Result<()> {
    let mut p = profile.checked()?;
    let previous: Option<String> = db
        .query_row(
            "SELECT config FROM translation_profiles WHERE id=?",
            [&p.id],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(raw) = previous {
        let old: Profile = serde_json::from_str(&raw)?;
        // A synced row must never move a saved key to a new endpoint, or
        // substitute another origin under an existing (possibly active) ID.
        ensure!(old.same_origin(&p), "translation_origin_changed");
        ensure!(old.base_url == p.base_url, "translation_endpoint_changed");
        if old
            .proxy
            .as_ref()
            .is_some_and(|v| v.get("url").is_some() || v.get("proxyUrl").is_some())
        {
            p.proxy = old.proxy.clone();
        }
        if old.slot() != p.slot() {
            ensure!(
                store
                    .get(&old.slot())
                    .map_err(|_| anyhow!("keystore_error"))?
                    .is_none(),
                "translation_endpoint_changed"
            );
        }
    }
    // Unlike editor saves this never selects the first profile or writes the vault.
    db.execute(
        "INSERT INTO translation_profiles(id,config,active) VALUES(?,?,0)
         ON CONFLICT(id) DO UPDATE SET config=excluded.config",
        params![p.id, serde_json::to_string(&p)?],
    )?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BookSetting {
    book_id: String,
    mode: String,
    #[serde(alias = "targetLanguage")]
    target_lang: String,
}

impl BookSetting {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.book_id.is_empty()
                && self.book_id.len() <= 256
                && !self.book_id.contains(['/', '\\', '@'])
                && portable_text(&self.book_id)
                && !self.book_id.chars().any(char::is_control)
                && matches!(self.mode.as_str(), "off" | "bilingual" | "translation_only")
                && valid_language(&self.target_lang),
            "invalid_settings"
        );
        Ok(())
    }
}

pub fn export_book_settings(db: &Connection, excluded_book_ids: &[String]) -> Result<Vec<Value>> {
    let excluded: std::collections::HashSet<_> = excluded_book_ids.iter().collect();
    let mut q = db.prepare(
        "SELECT book_id,mode,target_lang FROM translation_book_settings ORDER BY book_id",
    )?;
    let mut rows = q.query([])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let book_id: String = row.get(0)?;
        if !excluded.contains(&book_id) {
            let item = BookSetting {
                book_id,
                mode: row.get(1)?,
                target_lang: row.get(2)?,
            };
            item.validate()?;
            result.push(serde_json::to_value(item)?);
        }
    }
    Ok(result)
}

pub fn apply_book_settings(db: &Connection, rows: &[Value]) -> Result<()> {
    let settings = rows
        .iter()
        .map(|row| {
            let item: BookSetting =
                serde_json::from_value(row.clone()).map_err(|_| anyhow!("invalid_settings"))?;
            item.validate()?;
            Ok(item)
        })
        .collect::<Result<Vec<_>>>()?;
    for item in settings {
        set_book(db, &item.book_id, &item.mode, &item.target_lang)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PortableSettings {
    profiles: Vec<PortableTranslationProfileV1>,
    #[serde(default)]
    book_settings: Vec<Value>,
    // Advisory only. Selection is always a local action.
    #[serde(default, rename = "activeProfileId")]
    _active_profile_id: Option<String>,
}

// The parent module re-exports Profile but keeps settings private.
impl Profile {
    pub(crate) fn save_reader_book_settings(db: &Connection, rows: &[Value]) -> Result<()> {
        let tx = db.unchecked_transaction()?;
        apply_book_settings(&tx, rows)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn reader_book_settings(db: &Connection) -> Result<Vec<Value>> {
        let excluded: Vec<_> = ps_sync_byos::extensions::excluded_books(db)?
            .into_iter()
            .collect();
        export_book_settings(db, &excluded)
    }

    pub(crate) fn export_portable(db: &Connection, excluded: &[String]) -> Result<Value> {
        Ok(json!({
            "profiles": export_portable_profiles(db)?,
            "activeProfileId": export_active_profile_id(db)?,
            "bookSettings": export_book_settings(db, excluded)?,
        }))
    }

    pub(crate) fn apply_portable(
        db: &Connection,
        store: &mut impl KeyStore,
        data: &Value,
    ) -> Result<Value> {
        let input = if data.is_array() {
            json!({"profiles": data})
        } else {
            data.clone()
        };
        let bundle: PortableSettings =
            serde_json::from_value(input).map_err(|_| anyhow!("invalid_portable_profile"))?;
        ensure!(bundle.profiles.len() <= 32, "invalid_settings");
        let tx = db.unchecked_transaction()?;
        let mut ids = std::collections::HashSet::new();
        for profile in &bundle.profiles {
            ensure!(ids.insert(&profile.id), "duplicate_profile");
            apply_portable_profile(&tx, store, profile)?;
        }
        apply_book_settings(&tx, &bundle.book_settings)?;
        tx.commit()?;
        Ok(json!({"applied": ids.len(), "bookSettings": bundle.book_settings.len()}))
    }
}

#[cfg(test)]
mod portable_tests {
    use super::*;

    #[derive(Default)]
    struct Store(std::collections::HashMap<String, String>);

    impl KeyStore for Store {
        fn get(&self, slot: &str) -> Result<Option<String>> {
            Ok(self.0.get(slot).cloned())
        }
        fn set(&mut self, slot: &str, value: &str) -> Result<()> {
            self.0.insert(slot.to_owned(), value.to_owned());
            Ok(())
        }
        fn remove(&mut self, slot: &str) -> Result<()> {
            self.0.remove(slot);
            Ok(())
        }
    }

    fn legacy() -> Value {
        json!({"id":"example","protocol":"openai-compatible","baseUrl":"https://example.invalid/v1",
               "name":"Example","model":"sample","targetLanguage":"zh-CN"})
    }

    #[test]
    fn extension_profiles_and_books_are_readable_by_the_scheduler() -> Result<()> {
        use ps_sync_byos::extensions::{self, ExtensionPolicy};
        let a = Connection::open_in_memory()?;
        let b = Connection::open_in_memory()?;
        schema(&a)?;
        schema(&b)?;
        let mut store = Store::default();
        let mut p: Profile = serde_json::from_value(legacy())?;
        p.proxy = Some(json!({"mode":"direct"}));
        save_profile(&a, &mut store, &p, None)?;
        Profile::save_reader_book_settings(
            &a,
            &[json!({
                "bookId":"sample", "mode":"translation_only", "targetLang":"fr"
            })],
        )?;
        let policy = ExtensionPolicy::default();
        extensions::apply_extensions(&b, extensions::export_extensions(&a, policy)?, policy)?;
        let saved = profiles(&b, &store)?.remove(0);
        assert_eq!(saved["active"], false);
        let runtime: Profile = serde_json::from_value(saved)?;
        let network = provider::proxy_intent(&runtime)?.unwrap();
        assert_eq!(network.proxy_mode, ps_sync_byos::ProxyMode::Direct);
        assert_eq!(
            book(&b, "sample")?,
            Some(("translation_only".into(), "fr".into()))
        );
        assert_eq!(Profile::reader_book_settings(&b)?[0]["targetLang"], "fr");
        assert!(store.0.is_empty());
        Ok(())
    }

    #[test]
    fn deleting_a_local_profile_does_not_activate_an_import() -> Result<()> {
        let db = Connection::open_in_memory()?;
        schema(&db)?;
        let mut store = Store::default();
        let local: Profile = serde_json::from_value(legacy())?;
        save_profile(&db, &mut store, &local, None)?;
        let mut other = legacy();
        other["id"] = json!("staged");
        Profile::apply_portable(&db, &mut store, &json!([other]))?;
        delete_profile(&db, &mut store, &local.id)?;
        assert_eq!(export_active_profile_id(&db)?, None);
        Ok(())
    }

    #[test]
    fn portable_custom_proxy_uses_receiver_routing() -> Result<()> {
        let db = Connection::open_in_memory()?;
        schema(&db)?;
        let mut row = legacy();
        row["proxy"] = json!({"mode":"custom","url":"http://synthetic-proxy.invalid:8888"});
        db.execute(
            "INSERT INTO translation_profiles VALUES('example',?1,1)",
            [row.to_string()],
        )?;
        let exported = Profile::export_portable(&db, &[])?;
        assert!(!exported.to_string().contains("synthetic-proxy"));
        let runtime: Profile = serde_json::from_value(exported["profiles"][0].clone())?;
        assert!(provider::proxy_intent(&runtime)?.is_none());
        Ok(())
    }

    #[test]
    fn legacy_profile_exports_without_local_key_status_or_activation() -> Result<()> {
        let db = Connection::open_in_memory()?;
        schema(&db)?;
        let p: Profile = serde_json::from_value(legacy())?;
        assert!(p.proxy.is_none());
        let mut store = Store::default();
        save_profile(&db, &mut store, &p, Some("<REDACTED>"))?;
        assert_eq!(profiles(&db, &store)?[0]["hasApiKey"], true);
        let bundle = Profile::export_portable(&db, &[])?;
        let row = &bundle["profiles"][0];
        assert_eq!(row["enabled"], true);
        for key in ["hasApiKey", "apiKey", "active", "proxy"] {
            assert!(row.get(key).is_none());
        }
        assert!(!bundle.to_string().contains("<REDACTED>"));
        let other = Connection::open_in_memory()?;
        schema(&other)?;
        let mut empty = Store::default();
        Profile::apply_portable(&other, &mut empty, &bundle)?;
        assert_eq!(export_active_profile_id(&other)?, None);
        assert!(empty.0.is_empty());
        Ok(())
    }

    #[test]
    fn import_preserves_key_and_rejects_origin_changes_atomically() -> Result<()> {
        let db = Connection::open_in_memory()?;
        schema(&db)?;
        let p: Profile = serde_json::from_value(legacy())?;
        let mut store = Store::default();
        save_profile(&db, &mut store, &p, Some("<REDACTED>"))?;
        let before = store.0.clone();
        let mut item = export_portable_profiles(&db)?.remove(0);
        item.name = "Renamed".into();
        apply_portable_profile(&db, &mut store, &item)?;
        assert_eq!(export_portable_profiles(&db)?[0].name, "Renamed");
        item.base_url = "https://different.invalid/v1".into();
        let mut first = legacy();
        first["id"] = json!("new");
        assert!(Profile::apply_portable(&db, &mut store, &json!([first, item])).is_err());
        assert!(before == store.0);
        let rows = export_portable_profiles(&db)?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].base_url, p.base_url);
        assert_eq!(export_active_profile_id(&db)?.as_deref(), Some("example"));
        Ok(())
    }

    #[test]
    fn portable_validation_rejects_embedded_credentials_and_unknown_fields() -> Result<()> {
        let db = Connection::open_in_memory()?;
        schema(&db)?;
        for (key, value) in [
            ("baseUrl", json!("https://@example.invalid/v1")),
            (
                "baseUrl",
                json!("https://example.invalid/v1?key=<REDACTED>"),
            ),
            (
                "baseUrl",
                json!("https://example.invalid/v1/token%3D%3CREDACTED%3E"),
            ),
            ("systemPrompt", json!("Authorization: <REDACTED>")),
            ("name", json!("api_key=<REDACTED>")),
            ("apiKey", json!("<REDACTED>")),
            ("hasApiKey", json!(false)),
            ("proxy", json!({"mode":"direct","password":"<REDACTED>"})),
            (
                "proxy",
                json!({"mode":"custom","url":"https://example.invalid/?x=1"}),
            ),
        ] {
            let mut row = legacy();
            row[key] = value;
            assert!(Profile::apply_portable(&db, &mut Store::default(), &json!([row])).is_err());
        }
        assert!(export_portable_profiles(&db)?.is_empty());
        Ok(())
    }

    #[test]
    fn explicit_proxy_routing_and_excluded_books() -> Result<()> {
        let db = Connection::open_in_memory()?;
        schema(&db)?;
        let mut p: Profile = serde_json::from_value(legacy())?;
        assert!(provider::proxy_intent(&p)?.is_none());
        p.proxy = Some(json!({"inheritFromUpdater":true}));
        assert!(provider::proxy_intent(&p)?.is_none());
        p.proxy = Some(json!({"mode":"direct"}));
        let config = provider::resolve_translation_network(&p)?;
        assert_eq!(config.proxy_mode, ps_sync_byos::ProxyMode::Direct);
        assert!(config.proxy_url.is_none());
        set_book(&db, "excluded", "off", "en")?;
        set_book(&db, "included", "bilingual", "zh-CN")?;
        let mut rows = export_book_settings(&db, &["excluded".into()])?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["bookId"], "included");
        rows[0]["mode"] = json!("off");
        rows.push(json!({"bookId":"bad","mode":"invalid","targetLang":"en"}));
        assert!(apply_book_settings(&db, &rows).is_err());
        assert_eq!(book(&db, "included")?.unwrap().0, "bilingual");
        Ok(())
    }
}
