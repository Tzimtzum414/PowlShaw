use super::{
    assets::{AssetKind, AssetReferenceV1, validate_digest},
    schema::ensure_schema,
    valid_id, valid_label,
};
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PortableDictionaryV1 {
    pub dictionary_id: String,
    pub display_name: String,
    pub source_name: String,
    pub format: String,
    pub byte_size: u64,
    pub content_digest: String,
    pub enabled: bool,
    #[serde(alias = "priority")]
    pub sort_order: i64,
    pub asset: Option<AssetReferenceV1>,
}

impl PortableDictionaryV1 {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            valid_id(&self.dictionary_id)
                && valid_label(&self.display_name)
                && valid_label(&self.source_name)
                && matches!(self.format.as_str(), "stardict" | "mdict" | "tsv" | "json"),
            "invalid dictionary metadata"
        );
        // Legacy metadata without an installed binary is never a usable asset.
        if self.content_digest.is_empty() {
            ensure!(
                self.byte_size == 0 && self.asset.is_none(),
                "missing dictionary digest"
            );
        } else {
            validate_digest(&self.content_digest)?;
            ensure!(self.byte_size > 0, "invalid dictionary size");
        }
        if let Some(asset) = &self.asset {
            asset.validate()?;
            ensure!(
                asset.kind == AssetKind::Dictionary
                    && asset.content_digest == self.content_digest
                    && asset.byte_size == self.byte_size,
                "dictionary asset mismatch"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InstallationState {
    Installed,
    Downloadable,
    Needed,
}

/// Run at local install time on the verified binary, never on a path from sync.
pub fn record_installation(
    db: &Connection,
    id: &str,
    local_path: &str,
    mut binary: impl Read,
) -> Result<()> {
    ensure!(
        valid_id(id) && !local_path.is_empty(),
        "invalid dictionary installation"
    );
    let mut hash = Sha256::new();
    let mut buffer = [0; 32 * 1024];
    let mut size = 0u64;
    loop {
        let n = binary.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        size += n as u64;
    }
    ensure!(size != 0, "empty dictionary");
    ensure_schema(db)?;
    db.execute(
        "INSERT INTO dictionary_installations(dictionary_id,content_digest,byte_size,local_path)
         VALUES (?1,?2,?3,?4) ON CONFLICT(dictionary_id) DO UPDATE SET
         content_digest=excluded.content_digest,byte_size=excluded.byte_size,local_path=excluded.local_path",
        params![id, format!("{:x}", hash.finalize()), size, local_path],
    )?;
    Ok(())
}

pub fn installation_state(
    db: &Connection,
    item: &PortableDictionaryV1,
) -> Result<InstallationState> {
    item.validate()?;
    let installed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM dictionary_installations
        WHERE dictionary_id=?1 AND content_digest=?2 AND byte_size=?3 AND length(local_path)>0)",
        params![item.dictionary_id, item.content_digest, item.byte_size],
        |row| row.get(0),
    )?;
    Ok(if installed && !item.content_digest.is_empty() {
        InstallationState::Installed
    } else if item.asset.is_some() {
        InstallationState::Downloadable
    } else {
        InstallationState::Needed
    })
}

pub fn apply_dictionary(db: &Connection, item: &PortableDictionaryV1) -> Result<InstallationState> {
    item.validate()?;
    ensure_schema(db)?;
    super::atomic(db, || apply_catalog_row(db, item))
}

fn apply_catalog_row(db: &Connection, item: &PortableDictionaryV1) -> Result<InstallationState> {
    let state = installation_state(db, item)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS dictionary_catalog_v1(
            id TEXT PRIMARY KEY,display_name TEXT NOT NULL,source_name TEXT NOT NULL,
            format TEXT NOT NULL,byte_size INTEGER NOT NULL,content_digest TEXT NOT NULL,
            enabled INTEGER NOT NULL,sort_order INTEGER NOT NULL) STRICT;",
    )?;
    db.execute(
        "INSERT INTO dictionary_catalog_v1
         (id,display_name,source_name,format,byte_size,content_digest,enabled,sort_order)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
         ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,
         source_name=excluded.source_name,format=excluded.format,byte_size=excluded.byte_size,
         content_digest=excluded.content_digest,enabled=excluded.enabled,sort_order=excluded.sort_order",
        params![item.dictionary_id,item.display_name,item.source_name,item.format,
            item.byte_size,item.content_digest,item.enabled,item.sort_order],
    )?;
    db.execute(
        "INSERT INTO dictionary_catalog(dictionary_id,profile_json,sort_order)
         VALUES (?1,?2,?3) ON CONFLICT(dictionary_id)
         DO UPDATE SET profile_json=excluded.profile_json,sort_order=excluded.sort_order",
        params![
            item.dictionary_id,
            serde_json::to_string(item)?,
            item.sort_order
        ],
    )?;
    // The native catalog owns the editable metadata. Sync never creates an
    // installation or replaces its local path, format, index or word count.
    let columns = super::columns(db, "dictionaries")?;
    if ["id", "name", "sort_order", "enabled"]
        .iter()
        .all(|key| columns.contains(*key))
    {
        db.execute(
            "UPDATE dictionaries SET name=?1, enabled=?2, sort_order=?3 WHERE id=?4",
            params![
                item.display_name,
                item.enabled,
                item.sort_order,
                item.dictionary_id
            ],
        )?;
    } else if state == InstallationState::Installed && columns.contains("enabled") {
        let id = if columns.contains("dictionary_id") {
            "dictionary_id"
        } else {
            "id"
        };
        let order = if columns.contains("sort_order") {
            ",sort_order=?3"
        } else if columns.contains("priority") {
            ",priority=?3"
        } else {
            ""
        };
        if order.is_empty() {
            db.execute(
                &format!("UPDATE dictionaries SET enabled=?1 WHERE {id}=?2"),
                params![item.enabled, item.dictionary_id],
            )?;
        } else {
            db.execute(
                &format!("UPDATE dictionaries SET enabled=?1{order} WHERE {id}=?2"),
                params![item.enabled, item.dictionary_id, item.sort_order],
            )?;
        }
    }
    Ok(state)
}

pub fn export_catalog(db: &Connection) -> Result<Vec<PortableDictionaryV1>> {
    ensure_schema(db)?;
    let mut items = BTreeMap::new();
    for item in super::json_rows::<PortableDictionaryV1>(
        db,
        "SELECT profile_json FROM dictionary_catalog ORDER BY dictionary_id",
    )? {
        item.validate()?;
        items.insert(item.dictionary_id.clone(), item);
    }
    if db.table_exists(None, "dictionary_catalog_v1")? {
        let mut query = db.prepare(
            "SELECT id,display_name,source_name,format,byte_size,content_digest,enabled,sort_order
             FROM dictionary_catalog_v1",
        )?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let dictionary_id: String = row.get(0)?;
            let content_digest: String = row.get(5)?;
            let byte_size: u64 = row.get(4)?;
            let asset = items
                .get(&dictionary_id)
                .and_then(|d| d.asset.clone())
                .filter(|a| a.content_digest == content_digest && a.byte_size == byte_size);
            let item = PortableDictionaryV1 {
                dictionary_id,
                display_name: row.get(1)?,
                source_name: row.get(2)?,
                format: row.get(3)?,
                byte_size,
                content_digest,
                enabled: row.get(6)?,
                sort_order: row.get(7)?,
                asset,
            };
            item.validate()?;
            items.insert(item.dictionary_id.clone(), item);
        }
    }
    let columns = super::columns(db, "dictionaries")?;
    if !columns.is_empty() {
        let id = if columns.contains("dictionary_id") {
            "dictionary_id"
        } else {
            "id"
        };
        let name = if columns.contains("display_name") {
            "display_name"
        } else {
            "name"
        };
        let source = if columns.contains("source_name") {
            "source_name"
        } else if db.table_exists(None, "dictionary_manifest_cache")? {
            "(SELECT source_name FROM dictionary_manifest_cache m WHERE m.id=dictionaries.id)"
        } else {
            "NULL"
        };
        let order = if columns.contains("sort_order") {
            "sort_order"
        } else if columns.contains("priority") {
            "priority"
        } else {
            "0"
        };
        let mut query = db.prepare(&format!(
            "SELECT {id},{name},{source},format,enabled,{order} FROM dictionaries ORDER BY {id}"
        ))?;
        let mut rows = query.query([])?;
        while let Some(row) = rows.next()? {
            let dictionary_id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let display_name = name
                .rsplit(['/', '\\'])
                .next()
                .filter(|s| valid_label(s))
                .unwrap_or("Dictionary")
                .to_owned();
            let catalog = items.get(&dictionary_id);
            let source: Option<String> = row.get(2)?;
            let source_name = source
                .as_deref()
                .and_then(|s| s.rsplit(['/', '\\']).next())
                .filter(|s| valid_label(s))
                .or_else(|| catalog.map(|d| d.source_name.as_str()))
                .unwrap_or(&display_name)
                .to_owned();
            let local: Option<(String, u64)> = db.query_row(
                "SELECT content_digest,byte_size FROM dictionary_installations WHERE dictionary_id=?1",
                [&dictionary_id], |r| Ok((r.get(0)?, r.get(1)?)),
            ).optional()?;
            let (content_digest, byte_size) = local
                .or_else(|| catalog.map(|d| (d.content_digest.clone(), d.byte_size)))
                .unwrap_or_default();
            let asset = items
                .get(&dictionary_id)
                .and_then(|d| d.asset.clone())
                .filter(|a| a.content_digest == content_digest && a.byte_size == byte_size);
            let item = PortableDictionaryV1 {
                dictionary_id,
                display_name,
                source_name,
                format: row.get(3)?,
                byte_size,
                content_digest,
                enabled: row.get(4)?,
                sort_order: row.get(5)?,
                asset,
            };
            item.validate()?;
            items.insert(item.dictionary_id.clone(), item);
        }
    }
    let mut items: Vec<_> = items.into_values().collect();
    items.sort_by_key(|d| d.sort_order);
    Ok(items)
}
