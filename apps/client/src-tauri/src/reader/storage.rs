use crate::{commands::Client, updater};
use anyhow::Result;
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};

const DAY: u64 = 86400;
#[derive(Default)]
struct Usage {
    local: u64,
    reading: u64,
    db: u64,
    fonts: u64,
    covers: u64,
    network: u64,
    temp: u64,
    installers: u64,
    transfers: u64,
    fts: u64,
    safe: u64,
    total: u64,
    freed: u64,
}
fn regular(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    !meta.is_symlink()
}

// A checkpoint and its manifest age together. A partially resumed job may
// have a very old manifest next to a just-written .part file.
fn expired_transfer(path: &Path) -> bool {
    path.parent()
        .and_then(|dir| fs::read_dir(dir).ok())
        .is_some_and(|mut entries| {
            entries.all(|entry| {
                entry
                    .ok()
                    .and_then(|entry| entry.path().symlink_metadata().ok())
                    .is_some_and(|meta| {
                        regular(&meta)
                            && meta.is_file()
                            && meta
                                .modified()
                                .ok()
                                .and_then(|m| m.elapsed().ok())
                                .is_some_and(|age| age.as_secs() >= 7 * DAY)
                    })
            })
        })
}
struct Scan {
    originals: HashSet<String>,
    variants: HashSet<String>,
    protected: HashSet<String>,
    removed_variants: Vec<String>,
    installer: Option<String>,
    clean: bool,
    transfers: bool,
}
impl Scan {
    fn load(
        p: &ps_db::Partition,
        installer: Option<String>,
        clean: bool,
        transfers: bool,
    ) -> Result<Self> {
        // Take one consistent snapshot of file ownership. Only owned paths
        // survive this function, so even a slow walk cannot pin the WAL.
        let tx = p.db.unchecked_transaction()?;
        let paths = |sql: &str| -> Result<HashSet<String>> {
            Ok(tx
                .prepare(sql)?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?)
        };
        let scan = Self {
            clean,
            transfers,
            installer,
            originals: paths(
                "SELECT a.relative_path FROM assets a JOIN local_books b ON a.book_id=b.id WHERE a.kind='source_book' AND b.storage_mode='copy' AND b.local_file_released=0",
            )?,
            protected: paths("SELECT relative_path FROM assets WHERE relative_path IS NOT NULL")?,
            variants: paths(
                "SELECT v.relative_path FROM cover_variants v WHERE EXISTS(SELECT 1 FROM cover_variants big WHERE big.book_id=v.book_id AND big.width>v.width)",
            )?,
            removed_variants: Vec::new(),
        };
        tx.commit()?;
        Ok(scan)
    }

    fn walk(&mut self, base: &Path, path: &Path, usage: &mut Usage, depth: usize) -> Result<()> {
        if depth > 16 {
            return Ok(());
        }
        let Ok(meta) = path.symlink_metadata() else {
            return Ok(());
        };
        if !regular(&meta) {
            return Ok(());
        }
        if meta.is_dir() {
            for entry in fs::read_dir(path)?.flatten() {
                self.walk(base, &entry.path(), usage, depth + 1)?;
            }
            return Ok(());
        }
        if !meta.is_file() {
            return Ok(());
        }
        let rel = path
            .strip_prefix(base)?
            .to_string_lossy()
            .replace('\\', "/");
        let dir = rel.split_once('/').map_or("", |(d, _)| d);
        let size = meta.len();
        let age = meta
            .modified()
            .ok()
            .and_then(|m| m.elapsed().ok())
            .map_or(0, |d| d.as_secs());
        let filename = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        let (bucket, eligible) = match dir {
            "originals" if self.originals.contains(&rel) => (&mut usage.local, false),
            "reading" => (&mut usage.reading, false),
            "fonts" => (&mut usage.fonts, false),
            "covers" => (&mut usage.covers, self.variants.contains(&rel)),
            "net-cache" => (&mut usage.network, true),
            "tmp" | "temp" | "share" | "share-cache" => (&mut usage.temp, age >= DAY),
            "updates"
                if updater::safe_file_name(filename)
                    && self.installer.as_deref() != Some(filename) =>
            {
                (&mut usage.installers, !updater::downloading())
            }
            "transfers" => (
                &mut usage.transfers,
                self.transfers
                    && age >= 7 * DAY
                    && (filename == "manifest.json"
                        || filename.starts_with("original.")
                        || filename.starts_with(".tmp"))
                    && expired_transfer(path)
                    && crate::sync::management::active_control().is_none(),
            ),
            "" if filename.starts_with(".tmp") => (&mut usage.temp, age >= DAY),
            _ => (&mut usage.db, false),
        };
        let eligible = eligible && !self.protected.contains(&rel);
        if eligible && self.clean && fs::remove_file(path).is_ok() {
            usage.freed += size;
            if dir == "covers" {
                self.removed_variants.push(rel);
            }
            return Ok(());
        }
        if eligible && dir != "transfers" {
            usage.safe += size;
        }
        *bucket += size;
        usage.total += size;
        Ok(())
    }
}
pub(crate) fn usage(c: &Client, clean: bool, args: &Value, cache: Option<&Path>) -> Result<Value> {
    let mut u = Usage::default();
    let installer = updater::UpdatePrefs::load(&c.personal)?.last_downloaded_file_name;
    for p in c.parts() {
        if clean {
            p.db.execute("DELETE FROM remote_cache", [])?;
            p.db.execute_batch("PRAGMA shrink_memory;")?;
        }
        let mut scan = Scan::load(
            p,
            installer.clone(),
            clean,
            args["clearIncompleteTransfers"] == true,
        )?;
        let walked = scan.walk(&p.dir, &p.dir, &mut u, 0);
        // Account for successful unlinks even if a later directory failed.
        if !scan.removed_variants.is_empty() {
            p.db.execute(
                "DELETE FROM cover_variants WHERE relative_path IN (SELECT value FROM json_each(?))",
                [serde_json::to_string(&scan.removed_variants)?],
            )?;
        }
        walked?;
        if p.scope == "device"
            && let Some(cache) = cache
        {
            for dir in ["share", "updates"] {
                scan.walk(cache, &cache.join(dir), &mut u, 0)?;
            }
        }
        u.fts += p.db.query_row(
            "SELECT coalesce(sum(length(block)),0) FROM chapter_fts_data",
            [],
            |r| r.get::<_, u64>(0),
        )?;
        if p.scope != "device" {
            u.reading += p.db.query_row(
                "SELECT coalesce(sum(length(CAST(paragraphs_json AS BLOB))),0) FROM spine_items",
                [],
                |r| r.get::<_, u64>(0),
            )?;
        }
    }
    let classified = u.local
        + u.reading
        + u.fonts
        + u.covers
        + u.network
        + u.temp
        + u.installers
        + u.transfers
        + u.fts;
    Ok(
        json!({"localBooksBytes":u.local,"coReadingCacheBytes":u.reading,"notesAndDbBytes":u.total.saturating_sub(classified),
        "importedFontsBytes":u.fonts,"coverThumbnailsBytes":u.covers,"netCacheBytes":u.network,"tempFilesBytes":u.temp,
        "oldInstallersBytes":u.installers,"incompleteTransfersBytes":u.transfers,"ftsIndexBytes":u.fts,
        "safeCleanableBytes":u.safe,"totalDiskBytes":u.total,"freedBytes":u.freed}),
    )
}
