use crate::{commands::Client, updater};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};

const DAY: u64 = 86400;
#[derive(Default)]
struct Usage {
    local: u64,
    text: u64,
    overhead: u64,
    unknown: u64,
    dictionary: u64,
    translation: u64,
    pending: u64,
    reclaim: u64,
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
    categories: Option<HashSet<String>>,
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
            categories: None,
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
            "dictionaries" | "dictionary" => (&mut usage.dictionary, false),
            "updates" if self.installer.as_deref() == Some(filename) => (&mut usage.pending, false),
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
            "" if matches!(
                filename,
                "library.sqlite"
                    | "account.sqlite"
                    | "library.sqlite-wal"
                    | "account.sqlite-wal"
                    | "library.sqlite-shm"
                    | "account.sqlite-shm"
            ) =>
            {
                (&mut usage.overhead, false)
            }
            _ => (&mut usage.unknown, false),
        };
        let eligible = eligible && !self.protected.contains(&rel);
        let category = match dir {
            "covers" => "coverThumbnails",
            "net-cache" => "netCache",
            "updates" => "oldInstallers",
            "transfers" => "incompleteTransfers",
            _ => "tempFiles",
        };
        if eligible
            && self.clean
            && selected(&self.categories, category)
            && fs::remove_file(path).is_ok()
        {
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

fn selected(categories: &Option<HashSet<String>>, name: &str) -> bool {
    let alias = match name {
        "coverThumbnails" => Some("covers"),
        "netCache" => Some("network"),
        "tempFiles" => Some("temp"),
        "oldInstallers" => Some("installers"),
        "translationCache" => Some("translation"),
        "incompleteTransfers" => Some("transfers"),
        _ => None,
    };
    categories.as_ref().is_none_or(|c| {
        c.contains(name)
            || c.contains(&format!("{name}Bytes"))
            || alias.is_some_and(|short| c.contains(short))
    })
}
fn has_dbstat(db: &rusqlite::Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_module_list WHERE name='dbstat')",
        [],
        |r| r.get(0),
    )?)
}

fn database(p: &ps_db::Partition, u: &mut Usage) -> Result<()> {
    let db = &p.db;
    u.safe += db.query_row(
        "SELECT (SELECT coalesce(sum(length(CAST(payload_json AS BLOB))),0) FROM remote_cache)
        +(SELECT coalesce(sum(length(CAST(translated_text AS BLOB))),0) FROM translation_cache)",
        [],
        |r| r.get::<_, u64>(0),
    )?;
    u.reclaim += db.query_row(
        "SELECT freelist_count*page_size FROM pragma_freelist_count,pragma_page_size",
        [],
        |r| r.get::<_, u64>(0),
    )?;
    // dbstat accounts for overflow pages and indexes. The remaining physical
    // files include WAL frames, shared memory, freelist and pointer maps.
    if !has_dbstat(db)? {
        // Keep the measured files in overhead on SQLite builds without dbstat.
        return Ok(());
    }
    let mut st=db.prepare("SELECT coalesce(s.tbl_name,d.name),sum(d.pgsize) FROM dbstat d LEFT JOIN sqlite_schema s ON s.name=d.name WHERE d.aggregate=1 GROUP BY 1")?;
    let mut rows = st.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(0)?;
        let bytes = row.get::<_, u64>(1)?.min(u.overhead);
        let bucket = match name.as_str() {
            "fts_map" => &mut u.fts,
            n if n.starts_with("chapter_fts_") => &mut u.fts,
            "spine_items" | "spine_images" | "spine_image_slots" | "epub_notes" | "epub_links"
            | "epub_definitions" | "publisher_books" | "publisher_fonts" | "publisher_chapters" => {
                if p.scope == "device" {
                    &mut u.text
                } else {
                    &mut u.reading
                }
            }
            "translation_cache" => &mut u.translation,
            "dictionaries" => &mut u.dictionary,
            "remote_cache" => &mut u.network,
            "cover_variants" => &mut u.covers,
            "marks"
            | "bookmarks"
            | "preferences"
            | "reading_progress"
            | "reading_sessions"
            | "chapter_completions"
            | "local_books"
            | "file_bindings"
            | "shelves"
            | "shelf_books"
            | "book_metadata_overrides"
            | "assets"
            | "client_settings"
            | "detached_mark_links"
            | "detached_bookmarks"
            | "detached_progress"
            | "mark_tombstones"
            | "translation_profiles"
            | "translation_book_settings"
            | "storage_locations"
            | "maintenance_jobs" => &mut u.db,
            "sqlite_schema" => continue,
            _ => &mut u.unknown,
        };
        *bucket += bytes;
        u.overhead -= bytes;
    }
    Ok(())
}
pub(crate) fn usage(c: &Client, clean: bool, args: &Value, cache: Option<&Path>) -> Result<Value> {
    let categories: Option<HashSet<String>> = serde_json::from_value(args["categories"].clone())?;
    let mut u = Usage::default();
    let installer = updater::UpdatePrefs::load(&c.personal)?.last_downloaded_file_name;
    for p in c.parts() {
        if clean {
            if selected(&categories, "netCache") {
                p.db.execute("DELETE FROM remote_cache", [])?;
            }
            if selected(&categories, "translationCache") {
                p.db.execute("DELETE FROM translation_cache", [])?;
            }
        }
        let mut scan = Scan::load(
            p,
            installer.clone(),
            clean,
            args["clearIncompleteTransfers"] == true
                || categories.is_some() && selected(&categories, "incompleteTransfers"),
        )?;
        scan.categories = categories.clone();
        let walked = scan.walk(&p.dir, &p.dir, &mut u, 0);
        if !scan.removed_variants.is_empty() {
            p.db.execute("DELETE FROM cover_variants WHERE relative_path IN (SELECT value FROM json_each(?))",[serde_json::to_string(&scan.removed_variants)?])?;
        }
        walked?;
        if p.scope == "device"
            && let Some(cache) = cache
        {
            for dir in ["share", "updates"] {
                scan.walk(cache, &cache.join(dir), &mut u, 0)?;
            }
        }
        if clean {
            u.freed += reclaim_pages(&p.db)?;
        } else {
            database(p, &mut u)?;
        }
    }
    if clean {
        let mut after = usage(c, false, args, cache)?;
        after["freedBytes"] = json!(u.freed);
        return Ok(after);
    }
    Ok(
        json!({"localBooksBytes":u.local,"localParsedTextBytes":u.text,"coReadingCacheBytes":u.reading,"notesAndDbBytes":u.db,
 "dbOverheadBytes":u.overhead,"unclassifiedBytes":u.unknown,"dictionariesBytes":u.dictionary,"translationCacheBytes":u.translation,"pendingInstallerBytes":u.pending,"reclaimableDbBytes":u.reclaim,
 "importedFontsBytes":u.fonts,"coverThumbnailsBytes":u.covers,"netCacheBytes":u.network,"tempFilesBytes":u.temp,
 "oldInstallersBytes":u.installers,"incompleteTransfersBytes":u.transfers,"ftsIndexBytes":u.fts,
 "safeCleanableBytes":u.safe,"totalDiskBytes":u.total,"freedBytes":u.freed}),
    )
}

// PASSIVE never waits for readers. Drain the vacuum statement (one row per page)
// and bound work even when a large import has left a long freelist.
fn reclaim_pages(db: &rusqlite::Connection) -> Result<u64> {
    let bytes = || {
        db.query_row(
            "SELECT page_count*page_size FROM pragma_page_count,pragma_page_size",
            [],
            |r| r.get::<_, u64>(0),
        )
    };
    let before = bytes()?;
    if db.pragma_query_value(None, "auto_vacuum", |r| r.get::<_, i32>(0))? == 2 {
        let mut vacuum = db.prepare("PRAGMA incremental_vacuum(1024)")?;
        let mut rows = vacuum.query([])?;
        while rows.next()?.is_some() {}
    }
    db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
    Ok(before.saturating_sub(bytes()?))
}

// The shared batch compressor selects rows with paragraphs_json. Some older
// EPUB and co-reading chapters only stored HTML. Preserve it losslessly too.
fn compact_html_only(db: &rusqlite::Connection) -> Result<usize> {
    let mut count = 0;
    let mut cursor = None::<String>;
    loop {
        let tx = db.unchecked_transaction()?;
        let batch = tx
            .prepare_cached(
                "SELECT s.id FROM spine_items s
            JOIN local_books b ON b.id=s.book_id
            WHERE s.content_codec='plain' AND s.paragraphs_json IS NULL AND s.html IS NOT NULL
            AND b.format NOT IN ('TXT','MD') AND b.status!='taken_down'
            AND NOT EXISTS(SELECT 1 FROM denied_local_books WHERE id=b.id)
            AND (?1 IS NULL OR s.id>?1) ORDER BY s.id LIMIT 16",
            )?
            .query_map([cursor.as_deref()], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        if batch.is_empty() {
            break;
        }
        for id in batch {
            let chapter = ps_db::content::read_chapter_content(&tx, &id)?;
            ps_db::content::write_chapter_content(
                &tx,
                &id,
                &chapter.paragraphs,
                chapter.html.as_deref(),
            )?;
            count += 1;
            cursor = Some(id);
        }
        tx.commit()?;
    }
    Ok(count)
}

fn compact_books(db: &rusqlite::Connection) -> Result<usize> {
    let timeout = db.pragma_query_value(None, "busy_timeout", |r| r.get::<_, u64>(0))?;
    db.busy_timeout(std::time::Duration::from_millis(250))?;
    let result = (|| -> Result<usize> {
        let books = db.prepare("SELECT id FROM local_books WHERE status!='taken_down'
            AND NOT EXISTS(SELECT 1 FROM denied_local_books WHERE id=local_books.id)
            AND EXISTS(SELECT 1 FROM spine_items WHERE book_id=local_books.id AND content_codec='plain' AND paragraphs_json IS NOT NULL)")?
            .query_map([], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut count = 0;
        for (index, book) in books.iter().enumerate() {
            // The shared codec commits every 16 chapters. Do not wrap it in an outer transaction.
            count += ps_db::content::compact_book_content(db, book)?;
            if index % 16 == 15 {
                db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
            }
        }
        count += compact_html_only(db)?;
        reclaim_pages(db)?;
        // Release the WAL file only if other readers and writers can yield immediately.
        db.busy_timeout(std::time::Duration::ZERO)?;
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(count)
    })();
    db.busy_timeout(std::time::Duration::from_millis(timeout))?;
    result
}

pub(crate) fn compact_storage(c: &mut Client, scope: &str, cache: Option<&Path>) -> Result<Value> {
    let before = usage(c, false, &Value::Null, cache)?["totalDiskBytes"]
        .as_u64()
        .unwrap_or_default();
    let mut count = 0;
    let mut matched = false;
    for p in c.parts() {
        if scope == "all" || scope == p.scope || scope == super::partition_name(p) {
            matched = true;
            count += compact_books(&p.db)?;
        }
    }
    ensure!(matched, "invalid scope");
    let mut after = usage(c, false, &Value::Null, cache)?;
    after["freedBytes"] =
        json!(before.saturating_sub(after["totalDiskBytes"].as_u64().unwrap_or(before)));
    after["compactedChapters"] = json!(count);
    Ok(after)
}

#[allow(dead_code)]
pub(crate) fn book_usage(c: &Client, book_id: &str) -> Result<Value> {
    let p = c.part(book_id)?;
    let db = &p.db;
    let bytes = |sql: &str| -> Result<u64> { Ok(db.query_row(sql, [book_id], |r| r.get(0))?) };
    let text = bytes(
        "SELECT coalesce(sum(coalesce(length(paragraphs_blob),length(CAST(paragraphs_json AS BLOB)),0)+coalesce(length(html_blob),length(CAST(html AS BLOB)),0)+coalesce(length(CAST(title_meta_json AS BLOB)),0)),0)
        + (SELECT coalesce(sum(length(CAST(body_text || coalesce(body_runs_json,'') || document_key AS BLOB))),0) FROM epub_definitions WHERE book_id=?1)
        + (SELECT coalesce(sum(length(CAST(label || target_document_key || link_id AS BLOB))),0) FROM epub_links WHERE book_id=?1)
        FROM spine_items WHERE book_id=?1",
    )?;
    let index = if has_dbstat(db)? {
        bytes(
            "SELECT coalesce((SELECT sum(pgsize) FROM dbstat WHERE aggregate=1 AND (name GLOB 'chapter_fts_*' OR name='fts_map' OR name GLOB 'sqlite_autoindex_fts_map_*'))*count(*)/(SELECT count(*) FROM fts_map),0) FROM fts_map m JOIN spine_items s ON s.id=m.spine_id WHERE book_id=?",
        )?
    } else {
        0
    };
    let translations = bytes(
        "SELECT coalesce(sum(length(CAST(translated_text AS BLOB))),0) FROM translation_cache WHERE book_id=?",
    )?;
    let network=bytes("SELECT coalesce(sum(length(CAST(payload_json AS BLOB))),0) FROM remote_cache
        WHERE root_ref IN (SELECT coalesce(remote_ref,id) FROM local_books WHERE id=?1) OR root_ref=?1")?;
    let mut cache = translations + network;
    let mut original = 0;
    let mut images = 0;
    let mut st=db.prepare("SELECT relative_path,kind FROM assets WHERE book_id=?1 AND state='ready' UNION SELECT relative_path,'cover' FROM cover_variants WHERE book_id=?1")?;
    let mut rows = st.query([book_id])?;
    while let Some(r) = rows.next()? {
        if let Ok(path) = super::confined(&p.dir, r.get_ref(0)?.as_str()?) {
            let size = path.metadata()?.len();
            match r.get_ref(1)?.as_str()? {
                "source_book" => original += size,
                "illustration" => images += size,
                _ => cache += size,
            }
        }
    }
    let reclaimable = index
        + translations
        + network
        + if p.scope == "device" {
            0
        } else {
            text + images
        };
    Ok(json!({
        "bookId":book_id, "originalBytes":original, "textBytes":text,
        "imageBytes":images, "indexBytes":index, "cacheBytes":cache,
        "reclaimableBytes":reclaimable, "indexEstimated":true
    }))
}

#[allow(dead_code)]
pub(crate) fn release_book_cache(
    c: &mut Client,
    book_id: &str,
    categories: &[String],
) -> Result<Value> {
    let has = |s: &str| {
        categories
            .iter()
            .any(|x| x.strip_suffix("Bytes").unwrap_or(x) == s)
    };
    let before = book_usage(c, book_id)?;
    let p = c.part(book_id)?;
    let account = p.scope != "device";
    let media = account && (has("images") || has("image"));
    let comic: bool = p.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM spine_items WHERE book_id=? AND kind='comic_page')",
        [book_id],
        |r| r.get(0),
    )?;
    let release = account && (has("coReadingCache") || has("text") || media && comic);
    let cache = has("cache") || release;
    let free_index = release || has("index") || has("ftsIndex");
    ensure!(
        free_index
            || media
            || cache
            || has("netCache")
            || has("translationCache")
            || has("translation"),
        "no applicable cache category"
    );
    let tx = rusqlite::Transaction::new_unchecked(&p.db, rusqlite::TransactionBehavior::Immediate)?;
    if cache || has("netCache") {
        tx.execute("DELETE FROM remote_cache WHERE root_ref IN (SELECT coalesce(remote_ref,id) FROM local_books WHERE id=?1) OR root_ref=?1",[book_id])?;
    }
    if cache || has("translationCache") || has("translation") {
        tx.execute("DELETE FROM translation_cache WHERE book_id=?", [book_id])?;
    }
    if free_index {
        ps_db::clear_book_index(&tx, book_id)?;
        if release {
            tx.execute("DELETE FROM pending_fts_index WHERE book_id=?", [book_id])?;
        } else {
            p.queue_deferred_fts(book_id)?;
        }
    }
    if release || media {
        tx.execute("INSERT OR IGNORE INTO pending_unlinks SELECT book_id,relative_path FROM assets WHERE book_id=? AND kind='illustration' AND relative_path LIKE 'reading/%'",[book_id])?;
        tx.execute(
            "DELETE FROM assets WHERE book_id=? AND kind='illustration'",
            [book_id],
        )?;
    }
    if release {
        ps_db::clear_epub_semantics(&tx, book_id)?;
        tx.execute("DELETE FROM spine_items WHERE book_id=?", [book_id])?;
        tx.execute(
            "UPDATE local_books SET availability='missing' WHERE id=? AND status!='taken_down'",
            [book_id],
        )?;
    }
    c.ensure_readable(p, book_id)?;
    tx.commit()?;
    c.close_book(book_id);
    let p = c.part(book_id)?;
    if release || media {
        p.finish_cleanup()?;
    }
    let freed_pages = reclaim_pages(&p.db)?;
    let after = book_usage(c, book_id)?;
    let freed_images = before["imageBytes"]
        .as_u64()
        .unwrap_or_default()
        .saturating_sub(after["imageBytes"].as_u64().unwrap_or_default());
    Ok(
        json!({"bookId":book_id,"before":before,"after":after,"released":true,"freedBytes":freed_images+freed_pages}),
    )
}

#[cfg(all(test, desktop))]
#[test]
fn release_concluded_book_cache_keeps_bookmarks_marks_and_time() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = super::test_client(root.path())?;
    let p = ps_db::Partition::open(&root.path().join("acct"), "acct:alice")?;
    crate::commands::prepare(&p)?;
    p.db.execute_batch("INSERT INTO local_books(id,source_kind,remote_ref,stable_identity,title,format,created_at,enrolled,status)
 VALUES('b','reading_book','ref','reading:book','book','COREADING',0,1,'concluded');
 INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid) VALUES('a','b',0,'chapter','a',1);
 INSERT INTO marks(id,book_id,kind,note,updated_at) VALUES('m','b','note','keep',0),('h','b','highlight','highlight',0);
 INSERT INTO bookmarks VALUES('k','b',0,'a','A','excerpt',0);
 INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state) VALUES('img','b','illustration','reading/sample',4,'d','image/png','ready');")?;
    fs::write(p.dir.join("reading/sample"), b"test")?;
    let lines = vec!["needle".to_owned()];
    ps_db::content::write_chapter_content(&p.db, "a", &lines, Some("<p>needle</p>"))?;
    ps_db::index_chapter(&p.db, "b", 0, &lines)?;
    p.record_session("s", "b", 1000, 59)?;
    c.account = Some(p);
    assert_eq!(book_usage(&c, "b")?["imageBytes"], 4);
    let before = book_usage(&c, "b")?["textBytes"].as_u64().unwrap();
    let p = c.account.as_ref().unwrap();
    p.navigate("b", 0, 2)?;
    p.db.execute_batch("UPDATE local_books SET semantic_version=1,semantic_generation=1;
 INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,kind,body_text) VALUES('b',1,'d','a','footnote','body');
 INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,ordinal,channel,kind,definition_id,source_kind,label,target_document_key)
 VALUES('b',1,'l','a',0,0,0,'annotation','footnote','d','point','1','a');")?;
    assert!(book_usage(&c, "b")?["textBytes"].as_u64().unwrap() >= before + 8);
    let result = release_book_cache(&mut c, "b", &["coReadingCache".into()])?;
    assert_eq!(result["after"]["textBytes"], 0);
    let p = c.account.as_ref().unwrap();
    assert!(!p.dir.join("reading/sample").exists());
    assert!(p.db.query_row(
        "SELECT (SELECT count(*) FROM marks)=2 AND (SELECT count(*) FROM bookmarks)=1
 AND (SELECT credited_seconds FROM reading_sessions)=59 AND NOT EXISTS(SELECT 1 FROM fts_map)
 AND NOT EXISTS(SELECT 1 FROM epub_links) AND NOT EXISTS(SELECT 1 FROM epub_definitions) AND EXISTS(SELECT 1 FROM reading_progress WHERE book_id='b') AND (SELECT status='concluded' AND enrolled=1 AND semantic_version=0 FROM local_books)",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    p.record_denied_book("ref", None, "taken_down")?;
    assert!(book_usage(&c, "b").is_err());
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn compact_storage_preserves_text_and_skips_compressed_rows() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = super::test_client(root.path())?;
    let path = root.path().join("compact.txt");
    std::fs::write(&path, "测试压缩")?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    let spine: String = c.personal.db.query_row(
        "SELECT id FROM spine_items WHERE book_id=? LIMIT 1",
        [book],
        |r| r.get(0),
    )?;
    c.personal.db.execute("UPDATE spine_items SET paragraphs_json='[\"测试压缩\"]',content_codec='plain',paragraphs_blob=NULL WHERE id=?",[&spine])?;
    c.personal.db.execute_batch(
        "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
        VALUES('old','local','html-id','legacy','EPUB',0);
        INSERT INTO spine_items(id,book_id,ordinal,kind,href,html,fts_rowid)
        VALUES('legacy-html','old',0,'chapter','old','<p>HTML only</p>',999999)",
    )?;
    let usage = compact_storage(&mut c, "personal", None)?;
    assert_eq!(
        ps_db::content::read_chapter_content(&c.personal.db, "legacy-html")?
            .html
            .as_deref(),
        Some("<p>HTML only</p>")
    );
    assert!(c.personal.db.query_row(
        "SELECT html IS NULL AND html_blob IS NOT NULL FROM spine_items WHERE id='legacy-html'",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    assert!(usage["compactedChapters"].as_u64().unwrap() >= 1);
    assert_eq!(
        ps_db::content::read_chapter_content(&c.personal.db, &spine)?.paragraphs,
        ["测试压缩"]
    );
    assert_eq!(
        compact_storage(&mut c, "all", None)?["compactedChapters"],
        0
    );
    Ok(())
}
