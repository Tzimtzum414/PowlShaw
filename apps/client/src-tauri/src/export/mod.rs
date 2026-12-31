//! Return a managed TempPath. Keep it alive until the OS share/save handoff completes.
#![allow(dead_code)]
pub mod epub_pack;
pub mod resolver;
use anyhow::{Context, Result, ensure};
use rusqlite::Connection;
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;
pub fn ensure_schema(db: &Connection) -> Result<()> {
    // Export only reads the partition schema and owns no persistent tables.
    db.query_row("SELECT 1", [], |_| Ok(()))?;
    Ok(())
}
fn temporary(root: &Path, suffix: &str) -> Result<NamedTempFile> {
    let dir = root.join("share-cache");
    ensure!(!dir.is_symlink(), "unsafe_share_cache");
    std::fs::create_dir_all(&dir)?;
    ensure!(
        dir.canonicalize()?.starts_with(root.canonicalize()?),
        "unsafe_share_cache"
    );
    Ok(tempfile::Builder::new()
        .prefix("powlshaw-")
        .suffix(suffix)
        .tempfile_in(dir)?)
}
fn confined(root: &Path, relative: &str) -> Result<PathBuf> {
    ensure!(
        Path::new(relative)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_))),
        "unsafe_asset"
    );
    let path = root
        .join(relative)
        .canonicalize()
        .context("book_not_offline")?;
    ensure!(
        path.is_file() && path.starts_with(root.canonicalize()?),
        "unsafe_asset"
    );
    Ok(path)
}
