use super::*;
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
    tx.execute("INSERT INTO translation_profiles(id,config,active) VALUES(?,?,NOT EXISTS(SELECT 1 FROM translation_profiles)) ON CONFLICT(id) DO UPDATE SET config=excluded.config",params![p.id,serde_json::to_string(p)?])?;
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
    tx.execute("UPDATE translation_profiles SET active=1 WHERE id=(SELECT min(id) FROM translation_profiles) AND NOT EXISTS(SELECT 1 FROM translation_profiles WHERE active=1)",[])?;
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
