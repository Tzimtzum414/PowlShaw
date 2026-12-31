//! The default app directory remains the authority for desktop bootstrap.
#![allow(dead_code)]
pub mod bootstrap;
pub mod migrate;
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub id: String,
    pub kind: String,
    pub uri: String,
    pub display_name: String,
    pub enabled: bool,
}
pub fn ensure_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS storage_locations(
        id TEXT PRIMARY KEY,kind TEXT NOT NULL,uri TEXT NOT NULL,display_name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
    ) STRICT;",
    )?;
    Ok(())
}
pub fn save(db: &Connection, l: &Location) -> Result<()> {
    ensure!(
        !l.id.is_empty()
            && match l.kind.as_str() {
                "saf" => l.uri.starts_with("content://") && l.uri.contains("/tree/"),
                "personal" | "library" => std::path::Path::new(&l.uri).is_absolute(),
                _ => false,
            },
        "invalid_location"
    );
    db.execute("INSERT INTO storage_locations(id,kind,uri,display_name,enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,unixepoch()*1000,unixepoch()*1000)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,uri=excluded.uri,display_name=excluded.display_name,enabled=excluded.enabled,updated_at=excluded.updated_at",
        params![l.id,l.kind,l.uri,l.display_name,l.enabled])?;
    Ok(())
}
pub fn list(db: &Connection) -> Result<Vec<Location>> {
    let mut query = db.prepare(
        "SELECT id,kind,uri,display_name,enabled FROM storage_locations ORDER BY created_at,id",
    )?;
    Ok(query
        .query_map([], |r| {
            Ok(Location {
                id: r.get(0)?,
                kind: r.get(1)?,
                uri: r.get(2)?,
                display_name: r.get(3)?,
                enabled: r.get(4)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}
pub fn remove(db: &Connection, id: &str) -> Result<()> {
    db.execute("DELETE FROM storage_locations WHERE id=?", [id])?;
    Ok(())
}
#[test]
fn saf() -> Result<()> {
    let db = Connection::open_in_memory()?;
    ensure_schema(&db)?;
    ensure_schema(&db)?;
    save(
        &db,
        &Location {
            id: "1".into(),
            kind: "saf".into(),
            uri: "content://docs/tree/primary".into(),
            display_name: "books".into(),
            enabled: true,
        },
    )?;
    assert!(list(&db)?[0].enabled);
    remove(&db, "1")?;
    assert!(list(&db)?.is_empty());
    Ok(())
}
