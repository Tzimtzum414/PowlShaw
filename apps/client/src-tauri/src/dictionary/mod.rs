//! Offline dictionaries. Build in a private staging directory, publish only a complete index.
#![allow(dead_code)]
mod gbk;
mod lemmatize;
mod lzo;
mod mdict;
mod stardict;
#[cfg(test)]
mod tests;
mod tsv;
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OpenFlags, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};
const MAX_FILE: u64 = 16 * 1024 * 1024 * 1024;
const MAX_BLOCK: u64 = 64 * 1024 * 1024;

pub fn ensure_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS dictionaries(
        id TEXT PRIMARY KEY,name TEXT NOT NULL,format TEXT NOT NULL,relative_path TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,sort_order INTEGER NOT NULL DEFAULT 0,
        word_count INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS dictionary_catalog_v1(
        id TEXT PRIMARY KEY,display_name TEXT NOT NULL,source_name TEXT NOT NULL,
        format TEXT NOT NULL,byte_size INTEGER NOT NULL,content_digest TEXT NOT NULL,
        enabled INTEGER NOT NULL,sort_order INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS dictionary_manifest_cache(
        id TEXT PRIMARY KEY,source_name TEXT,stamp TEXT,digest TEXT,
        FOREIGN KEY(id) REFERENCES dictionaries(id) ON DELETE CASCADE
    ) STRICT;",
    )?;
    Ok(())
}
fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
fn ext(p: &Path) -> String {
    p.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}
fn folder(root: &Path, id: &str) -> Result<PathBuf> {
    ensure!(uuid::Uuid::parse_str(id).is_ok(), "invalid_dictionary_id");
    let base = root.join("dictionaries");
    let dir = base.join(id);
    ensure!(!base.is_symlink() && !dir.is_symlink(), "unsafe_dictionary");
    Ok(dir)
}
fn insert(
    db: &Connection,
    word: &str,
    offset: u64,
    size: u64,
    block: Option<(u64, bool)>,
) -> Result<()> {
    let word = word.trim();
    ensure!(!word.is_empty() && word.len() <= 16384, "invalid_word");
    let resource = block.is_some_and(|v| v.1);
    let folded = if resource {
        resource_key(word)?
    } else {
        word.to_lowercase()
    };
    db.prepare_cached("INSERT INTO words(word,word_fold,offset,size,record_block_idx,resource) VALUES(?,?,?,?,?,?)")?
        .execute(params![word,folded,offset,size,block.map(|v|v.0),resource])?;
    Ok(())
}
fn extract(path: &Path, dir: &Path) -> Result<Vec<PathBuf>> {
    let mut zip = zip::ZipArchive::new(File::open(path)?)?;
    ensure!(zip.len() <= 4096, "too_many_files");
    let mut remaining = MAX_FILE;
    let mut out = vec![];
    let mut folders = std::collections::HashMap::new();
    for i in 0..zip.len() {
        let mut item = zip.by_index(i)?;
        if item.is_dir() {
            continue;
        }
        let safe = item.enclosed_name().context("unsafe_archive")?;
        ensure!(
            safe.components()
                .all(|part| matches!(part, std::path::Component::Normal(_))),
            "unsafe_archive"
        );
        if item.is_symlink() || safe.iter().any(|n| hidden(&n.to_string_lossy())) {
            continue;
        }
        ensure!(out.len() < 512, "too_many_files");
        let name = safe.file_name().context("unsafe_archive")?;
        ensure!(
            !name.to_string_lossy().contains([':', '\\', '/']),
            "unsafe_archive"
        );
        // Numeric directories preserve sibling groups without trusting archive paths.
        let index = folders.len();
        let group = folders
            .entry(safe.parent().map(Path::to_owned))
            .or_insert(index);
        let parent = dir.join(group.to_string());
        fs::create_dir_all(&parent)?;
        let file = parent.join(name);
        if file.exists() {
            continue;
        }
        let mut dest = File::create_new(&file)?;
        let n = std::io::copy(&mut (&mut item).take(remaining + 1), &mut dest)?;
        ensure!(n <= remaining && n == item.size(), "invalid_archive_size");
        remaining -= n;
        out.push(file);
    }
    Ok(out)
}
fn is_safe_path(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    if meta.is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_file() || meta.is_dir()
}

fn hidden(name: &str) -> bool {
    name.starts_with('.') || name.eq_ignore_ascii_case("__MACOSX")
}
fn collect_folder(dir: &Path, depth: u8, files: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if hidden(&entry.file_name().to_string_lossy()) || !is_safe_path(&path) {
            continue;
        }
        if path.is_dir() {
            if depth < 4 {
                collect_folder(&path, depth + 1, files)?;
            }
        } else {
            ensure!(files.len() < 512, "too_many_files");
            files.push(path);
        }
    }
    Ok(())
}
fn companion(main: &Path, file: &Path) -> bool {
    let Some(name) = file.file_name() else {
        return false;
    };
    let name = name.to_string_lossy().to_ascii_lowercase();
    let stem = main
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let Some(suffix) = name.strip_prefix(&stem).and_then(|s| s.strip_prefix('.')) else {
        return false;
    };
    match ext(main).as_str() {
        "ifo" => matches!(suffix, "idx" | "idx.gz" | "dict" | "dict.dz" | "syn"),
        "mdx" => {
            suffix == "mdd"
                || suffix
                    .strip_suffix(".mdd")
                    .is_some_and(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        }
        _ => false,
    }
}
pub fn import(db: &Connection, root: &Path, paths: &[PathBuf], name: &str) -> Result<String> {
    ensure_schema(db)?;
    ensure!(
        !paths.is_empty() && paths.iter().all(|p| is_safe_path(p)),
        "invalid_dictionary_files"
    );
    let id = uuid::Uuid::new_v4().to_string();
    let dest = folder(root, &id)?;
    let parent = dest.parent().unwrap();
    fs::create_dir_all(parent)?;
    let stage = tempfile::tempdir_in(parent)?;
    let dir = stage.path();
    let extracted = tempfile::tempdir_in(parent)?;
    let mut files = Vec::new();
    for path in paths {
        if path.is_dir() {
            collect_folder(path, 0, &mut files)?;
        } else {
            files.push(path.clone());
        }
    }
    ensure!(files.len() <= 512, "too_many_files");
    files.sort();
    if !files
        .iter()
        .any(|p| matches!(ext(p).as_str(), "mdx" | "ifo" | "tsv" | "json" | "jsonl"))
        && let Some(archive) = files.iter().find(|p| ext(p) == "zip")
    {
        files = extract(archive, extracted.path())?;
    }
    if let Some(main) = files
        .iter()
        .find(|f| matches!(ext(f).as_str(), "ifo" | "mdx"))
        .cloned()
    {
        if paths.contains(&main)
            && let Some(parent) = main.parent()
            && let Ok(entries) = fs::read_dir(parent)
        {
            for entry in entries.flatten() {
                let path = entry.path();
                if companion(&main, &path)
                    && is_safe_path(&path)
                    && path.is_file()
                    && !files.contains(&path)
                {
                    ensure!(files.len() < 512, "too_many_files");
                    files.push(path);
                }
            }
        }
        files.retain(|f| f == &main || companion(&main, f));
        files.sort_by_key(|f| f.parent() != main.parent());
    }
    ensure!(
        files.len() <= 512
            && files
                .iter()
                .all(|f| !f.is_symlink() && f.metadata().is_ok_and(|m| m.len() <= MAX_FILE)),
        "invalid_dictionary_files"
    );
    let index = Connection::open(dir.join("index.sqlite"))?;
    index.execute_batch("PRAGMA temp_store=FILE;
        CREATE TABLE words(word TEXT,word_fold TEXT,offset INTEGER,size INTEGER,record_block_idx INTEGER,resource INTEGER);
        CREATE TABLE blocks(resource INTEGER,idx INTEGER,pos INTEGER,offset INTEGER,packed INTEGER,raw INTEGER,PRIMARY KEY(resource,idx));
        CREATE TABLE info(kind TEXT,encoding TEXT);")?;
    let tx = index.unchecked_transaction()?;
    let (kind, encoding, source) = if let Some(p) = files.iter().find(|f| ext(f) == "ifo") {
        ("stardict", stardict::build(&tx, dir, &files, p)?, p)
    } else if let Some(p) = files.iter().find(|f| ext(f) == "mdx") {
        let encoding = mdict::build(&tx, dir, p, false)?;
        let mut names = HashSet::new();
        for mdd in files.iter().filter(|f| ext(f) == "mdd") {
            if names.insert(
                mdd.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_ascii_lowercase(),
            ) {
                mdict::build(&tx, dir, mdd, true)?;
            }
        }
        ("mdict", encoding, p)
    } else {
        let p = files
            .iter()
            .find(|p| matches!(ext(p).as_str(), "txt" | "tsv" | "json" | "jsonl"))
            .context("unsupported_dictionary")?;
        tsv::build(&tx, dir, p)?;
        let fmt = if matches!(ext(p).as_str(), "json" | "jsonl") {
            "json"
        } else {
            "tsv"
        };
        (fmt, String::new(), p)
    };
    tx.execute("INSERT INTO info VALUES(?,?)", params![kind, encoding])?;
    tx.execute_batch("CREATE INDEX lookup_word ON words(resource,word_fold);")?;
    let n: i64 = tx.query_row("SELECT count(*) FROM words WHERE resource=0", [], |r| {
        r.get(0)
    })?;
    ensure!(n > 0, "empty_dictionary");
    tx.commit()?;
    drop(index);
    let source_name = source
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| safe_label(s));
    let tx = db.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO dictionaries(id,name,format,relative_path,sort_order,word_count,created_at)
        SELECT ?,?,?,?,coalesce(max(sort_order)+1,0),?,unixepoch()*1000 FROM dictionaries",
        params![id, name, kind, format!("dictionaries/{id}"), n],
    )?;
    tx.execute(
        "INSERT INTO dictionary_manifest_cache(id,source_name) VALUES(?,?)",
        params![id, source_name],
    )?;
    fs::rename(stage.path(), &dest)?;
    if let Err(err) = tx.commit() {
        fs::remove_dir_all(dest)?;
        return Err(err.into());
    }
    Ok(id)
}
pub fn list(db: &Connection) -> Result<Vec<Value>> {
    let mut q=db.prepare("SELECT id,name,format,word_count,enabled,sort_order FROM dictionaries ORDER BY sort_order,id")?;
    Ok(q.query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"format":r.get::<_,String>(2)?,
        "wordCount":r.get::<_,i64>(3)?,"enabled":r.get::<_,bool>(4)?,"sortOrder":r.get::<_,i64>(5)?})))?.collect::<rusqlite::Result<_>>()?)
}
pub fn set_enabled(db: &Connection, id: &str, enabled: bool) -> Result<()> {
    ensure!(
        db.execute(
            "UPDATE dictionaries SET enabled=? WHERE id=?",
            params![enabled, id]
        )? == 1,
        "dictionary_not_found"
    );
    Ok(())
}
pub fn reorder(db: &Connection, ids: &[String]) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    ensure!(
        ids.iter().collect::<HashSet<_>>().len() == ids.len() && ids.len() == list(&tx)?.len(),
        "invalid_order"
    );
    for (i, id) in ids.iter().enumerate() {
        ensure!(
            tx.execute(
                "UPDATE dictionaries SET sort_order=? WHERE id=?",
                params![i, id]
            )? == 1,
            "dictionary_not_found"
        );
    }
    tx.commit()?;
    Ok(())
}
pub fn configure(db: &Connection, items: &[(String, bool, i64)]) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let existing_ids = tx
        .prepare("SELECT id FROM dictionaries UNION SELECT id FROM dictionary_catalog_v1")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let seen: HashSet<&str> = items.iter().map(|(id, _, _)| id.as_str()).collect();
    ensure!(
        seen.len() == items.len()
            && items.len() == existing_ids.len()
            && items.iter().all(|(id, _, _)| existing_ids.contains(id)),
        "invalid_order"
    );
    let mut sorted = items.to_vec();
    sorted.sort_by_key(|(_, _, order)| *order);
    for (i, (id, enabled, _)) in sorted.iter().enumerate() {
        tx.execute(
            "UPDATE dictionaries SET enabled=?, sort_order=? WHERE id=?",
            params![*enabled, i as i64, id],
        )?;
        tx.execute(
            "UPDATE dictionary_catalog_v1 SET enabled=?, sort_order=? WHERE id=?",
            params![*enabled, i as i64, id],
        )?;
    }
    tx.commit()?;
    Ok(())
}
pub fn remove(db: &Connection, root: &Path, id: &str) -> Result<()> {
    let tx = db.unchecked_transaction()?;
    let remote = tx.execute("DELETE FROM dictionary_catalog_v1 WHERE id=?", [id])?;
    let local = tx.execute("DELETE FROM dictionaries WHERE id=?", [id])?;
    ensure!(local + remote > 0, "dictionary_not_found");
    if tx.table_exists(None, "dictionary_catalog")? {
        tx.execute(
            "DELETE FROM dictionary_catalog WHERE dictionary_id=?1",
            [id],
        )?;
    }
    if local != 0 {
        let dir = folder(root, id)?;
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
    }
    tx.commit()?;
    Ok(())
}
fn resource_key(name: &str) -> Result<String> {
    let path = name
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_lowercase();
    ensure!(
        !name.starts_with("//")
            && !path.contains([':', '%', '?', '#', '\0'])
            && !path.split('/').any(|p| matches!(p, ".." | "." | "")),
        "unsafe_resource"
    );
    Ok(path)
}
fn records(db: &Connection, dir: &Path, word: &str, resource: bool) -> Result<Vec<Vec<u8>>> {
    let mut query=db.prepare_cached("SELECT offset,size,record_block_idx FROM words WHERE resource=? AND word_fold=? ORDER BY rowid")?;
    let mut rows = query.query(params![resource, word])?;
    let mut result = Vec::new();
    let mut remaining = MAX_BLOCK;
    while let Some(row) = rows.next()? {
        let offset: u64 = row.get(0)?;
        let size: u64 = row.get(1)?;
        remaining = remaining.checked_sub(size).context("entry_too_large")?;
        let buf = if let Some(idx) = row.get::<_, Option<u64>>(2)? {
            mdict::read(db, dir, resource, idx, offset, size)?
        } else {
            let mut f = File::open(dir.join("data"))?;
            f.seek(SeekFrom::Start(offset))?;
            let mut buf = vec![0; size as usize];
            f.read_exact(&mut buf)?;
            buf
        };
        result.push(buf);
        if resource {
            break;
        }
    }
    Ok(result)
}
fn index(dir: &Path) -> Result<Connection> {
    Ok(Connection::open_with_flags(
        dir.join("index.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?)
}
pub fn resource(root: &Path, id: &str, name: &str) -> Result<(String, Vec<u8>)> {
    let dir = folder(root, id)?;
    let key = resource_key(name)?;
    let bytes = records(&index(&dir)?, &dir, &key, true)?
        .pop()
        .context("missing_resource")?;
    if key.ends_with(".css") {
        let css = std::str::from_utf8(&bytes)?.to_lowercase();
        ensure!(
            !css.contains(['@', '\\', '(', ')', '<', '>', '/']),
            "unsafe_css"
        );
        return Ok(("text/css".into(), bytes));
    }
    let mime = ps_reader_host::image_mime(&bytes)?;
    ensure!(
        matches!(
            mime,
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        ),
        "unsafe_image"
    );
    Ok((mime.to_string(), bytes))
}
fn sanitize(html: &str, id: &str) -> String {
    // ReaderHost's Ammonia policy permits title but drops class. Carry only
    // quoted class tokens through its parser. Never splice untrusted markup
    // back into the result, or enable style, script or external URLs.
    let marker = format!("ps-class-{}-", uuid::Uuid::new_v4());
    let mut doc = scraper::Html::parse_fragment(html);
    let link_marker = format!("ps-entry-{}-", uuid::Uuid::new_v4());
    for node in doc.tree.values_mut() {
        if let scraper::Node::Element(element) = node
            && element.name() == "a"
            && let Some(word) = element
                .attr("href")
                .and_then(|s| s.strip_prefix("entry://"))
            && !word.is_empty()
            && word.len() <= 2048
        {
            let value = format!(
                "{link_marker}{}",
                percent_encoding::utf8_percent_encode(
                    &percent_encoding::percent_decode_str(word).decode_utf8_lossy(),
                    percent_encoding::NON_ALPHANUMERIC
                )
            );
            let mut name = element
                .attrs
                .iter()
                .find(|(name, _)| name.local.as_ref() == "href")
                .unwrap()
                .0
                .clone();
            name.local = "title".into();
            element.attrs.clear();
            element.attrs.extend([(name, value.into())]);
        }
    }
    let markup = doc.html();
    let mut prepared = String::with_capacity(markup.len());
    let mut rest = markup.as_str();
    while let Some((before, after)) = rest.split_once(" class=") {
        prepared.push_str(before);
        if let Some(quote @ ('\'' | '"')) = after.chars().next()
            && let Some((classes, tail)) = after[1..].split_once(quote)
            && classes.len() <= 512
            && classes
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b" _-".contains(&c))
        {
            prepared.push_str(&format!(" title=\"{marker}{classes}\""));
            rest = tail;
        } else {
            prepared.push_str(" class=");
            rest = after;
        }
    }
    prepared.push_str(rest);
    let id = id.to_owned();
    let clean = ps_reader_host::sanitize_images(&prepared, move |src| {
        let path = resource_key(src).ok()?;
        Some(format!("psimg:{id}/{path}"))
    });
    clean
        .replace(&format!(" title=\"{link_marker}"), " href=\"entry://")
        .replace(&format!(" title=\"{marker}"), " class=\"")
        .replace(&format!(" title=&quot;{marker}"), " class=&quot;")
}
fn definition(db: &Connection, dir: &Path, id: &str, word: &str) -> Result<Option<String>> {
    let (kind, encoding): (String, String) =
        db.query_row("SELECT kind,encoding FROM info", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    let mut seen = HashSet::new();
    let mut queue = std::collections::VecDeque::from([word.to_owned()]);
    let mut definitions = Vec::new();
    let mut remaining = MAX_BLOCK;
    while let Some(current) = queue.pop_front() {
        if seen.len() >= 32 || !seen.insert(current.clone()) {
            continue;
        }
        for data in records(db, dir, &current, false)? {
            remaining = remaining
                .checked_sub(data.len() as u64)
                .context("entry_too_large")?;
            let html = match kind.as_str() {
                "mdict" => mdict::text(&data, &encoding)?,
                "stardict" => stardict::definition(&data, &encoding)?,
                _ => escape(&String::from_utf8_lossy(&data)),
            };
            if kind == "mdict"
                && let Some(link) = html.trim().strip_prefix("@@@LINK=")
            {
                queue.push_back(link.trim().to_lowercase());
            } else if !html.trim().is_empty() {
                definitions.push(sanitize(&html, id));
            }
        }
    }
    Ok((!definitions.is_empty()).then(|| definitions.join("<hr>")))
}
pub fn lookup(db: &Connection, root: &Path, input: &str) -> Result<Value> {
    let forms = lemmatize::candidates(input);
    let mut results = vec![];
    let mut suggestions = Vec::<String>::new();
    let Some(prefix) = forms.first() else {
        return Ok(json!({"results":[],"suggestions":[]}));
    };
    for item in list(db)?.into_iter().filter(|v| v["enabled"] == true) {
        let id = item["id"].as_str().unwrap();
        let dir = folder(root, id)?;
        if !dir.join("index.sqlite").is_file() {
            continue;
        }
        let dict = index(&dir)?;
        for word in &forms {
            if let Some(html) = definition(&dict, &dir, id, word)? {
                results
                    .push(json!({"dictionaryId":id,"name":item["name"],"word":word,"html":html}));
                break;
            }
        }
        if suggestions.len() < 8 {
            let mut q=dict.prepare("SELECT word FROM words WHERE resource=0 AND word_fold>=?1 AND word_fold<?2 ORDER BY word_fold LIMIT 16")?;
            for row in q.query_map(params![prefix, format!("{prefix}\u{10ffff}")], |r| {
                r.get::<_, String>(0)
            })? {
                let w = row?;
                if !suggestions.contains(&w) {
                    suggestions.push(w)
                }
                if suggestions.len() == 8 {
                    break;
                }
            }
        }
    }
    Ok(json!({"results":results,"suggestions":suggestions}))
}

const MAX_MANIFEST_BYTES: u64 = 4 * MAX_FILE;
const MAX_MANIFEST_ENTRIES: usize = 2048;

#[derive(Default)]
struct Manifest {
    files: Vec<(String, PathBuf, u64, Option<std::time::SystemTime>)>,
    bytes: u64,
    entries: usize,
}

impl Manifest {
    fn scan(root: &Path, rel_path: &str) -> Result<Self> {
        let mut dir = root.to_owned();
        for part in rel_path.split('/') {
            ensure!(
                !matches!(part, "" | "." | "..") && !part.contains(['\\', ':']),
                "unsafe_dictionary"
            );
            dir.push(part);
            ensure!(is_safe_path(&dir) && dir.is_dir(), "unsafe_dictionary");
        }
        let mut manifest = Self::default();
        manifest.visit(&dir, "", 0)?;
        ensure!(!manifest.files.is_empty(), "empty_dictionary");
        manifest.files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        Ok(manifest)
    }

    fn visit(&mut self, dir: &Path, prefix: &str, depth: usize) -> Result<()> {
        ensure!(depth <= 8, "dictionary_too_deep");
        for entry in fs::read_dir(dir)? {
            self.entries += 1;
            ensure!(self.entries <= MAX_MANIFEST_ENTRIES, "too_many_files");
            let entry = entry?;
            let path = entry.path();
            ensure!(is_safe_path(&path), "unsafe_dictionary");
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| anyhow::anyhow!("invalid_name"))?;
            ensure!(!name.contains(['\\', ':']), "unsafe_dictionary");
            let relative = format!("{prefix}{name}");
            let meta = entry.metadata()?;
            if meta.is_dir() {
                self.visit(&path, &format!("{relative}/"), depth + 1)?;
            } else {
                ensure!(
                    meta.is_file() && meta.len() <= MAX_FILE,
                    "invalid_dictionary_files"
                );
                self.bytes += meta.len();
                ensure!(self.bytes <= MAX_MANIFEST_BYTES, "dictionary_too_large");
                self.files
                    .push((relative, path, meta.len(), meta.modified().ok()));
            }
        }
        Ok(())
    }

    fn digest(&self) -> Result<String> {
        let mut sha = Sha256::new();
        let mut buf = vec![0u8; 64 * 1024];
        for (name, path, size, _) in &self.files {
            // Frame both fields so file boundaries cannot be confused with content.
            sha.update((name.len() as u64).to_be_bytes());
            sha.update(name.as_bytes());
            sha.update(size.to_be_bytes());
            ensure!(is_safe_path(path), "unsafe_dictionary");
            let mut file = File::open(path)?;
            let mut remaining = *size;
            while remaining != 0 {
                let n = remaining.min(buf.len() as u64) as usize;
                file.read_exact(&mut buf[..n])?;
                sha.update(&buf[..n]);
                remaining -= n as u64;
            }
            ensure!(file.read(&mut buf[..1])? == 0, "dictionary_changed");
        }
        Ok(format!("{:x}", sha.finalize()))
    }

    // Reopening the settings pane should not reread multi-GB dictionary files.
    // Timestamps are only used as a local cache hint, never in the wire digest.
    fn list_digest(&self, db: &Connection, id: &str) -> Result<String> {
        use rusqlite::OptionalExtension;
        let mut stamp = Sha256::new();
        for (name, _, size, modified) in &self.files {
            let Some(time) = modified.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            else {
                return self.digest();
            };
            stamp.update((name.len() as u64).to_be_bytes());
            stamp.update(name.as_bytes());
            stamp.update(size.to_be_bytes());
            stamp.update(time.as_nanos().to_be_bytes());
        }
        let stamp = format!("{:x}", stamp.finalize());
        if let Some(digest) = db
            .query_row(
                "SELECT digest FROM dictionary_manifest_cache WHERE id=? AND stamp=?",
                params![id, stamp],
                |row| row.get(0),
            )
            .optional()?
        {
            return Ok(digest);
        }
        let digest = self.digest()?;
        db.execute(
            "INSERT INTO dictionary_manifest_cache(id,stamp,digest) VALUES(?,?,?)
             ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp,digest=excluded.digest",
            params![id, stamp, digest],
        )?;
        Ok(digest)
    }
}

pub fn file_manifest_digest(root: &Path, rel_path: &str) -> Result<(u64, String)> {
    let manifest = Manifest::scan(root, rel_path)?;
    Ok((manifest.bytes, manifest.digest()?))
}

#[derive(Clone, Serialize, Deserialize)]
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
    #[serde(default)]
    pub installed_locally: bool,
}

fn safe_label(name: &str) -> bool {
    !matches!(name.trim(), "" | "." | "..")
        && ps_sync_byos::extensions::translation::portable_text(name)
        && !name.contains('%')
        && name.len() <= 512
        && !name.contains(['/', '\\', ':', '@'])
        && !name.chars().any(char::is_control)
}

impl PortableDictionaryV1 {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.dictionary_id.is_empty()
                && ps_sync_byos::extensions::translation::portable_text(&self.dictionary_id)
                && self.dictionary_id.len() <= 128
                && self
                    .dictionary_id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
                && safe_label(&self.display_name)
                && safe_label(&self.source_name)
                && matches!(self.format.as_str(), "stardict" | "mdict" | "tsv" | "json")
                && self.byte_size <= MAX_MANIFEST_BYTES
                && self.content_digest.len() == 64
                && self.content_digest.bytes().all(|c| c.is_ascii_hexdigit()),
            "invalid_dictionary_catalog"
        );
        Ok(())
    }
}

pub fn apply_catalog(db: &Connection, catalog: &[PortableDictionaryV1]) -> Result<()> {
    ensure_schema(db)?;
    let tx = db.unchecked_transaction()?;
    let mut ids = HashSet::new();
    for item in catalog {
        item.validate()?;
        ensure!(ids.insert(&item.dictionary_id), "duplicate_dictionary");
        // Installation status belongs to this device. The sender's flag proves
        // neither a local installation nor the existence of a downloadable asset.
        tx.execute(
            "INSERT INTO dictionary_catalog_v1
             (id,display_name,source_name,format,byte_size,content_digest,enabled,sort_order)
             VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name,
             source_name=excluded.source_name,format=excluded.format,byte_size=excluded.byte_size,
             content_digest=excluded.content_digest,enabled=excluded.enabled,sort_order=excluded.sort_order",
            params![item.dictionary_id, item.display_name, item.source_name, item.format,
                item.byte_size, item.content_digest, item.enabled, item.sort_order],
        )?;
        tx.execute(
            "UPDATE dictionaries SET name=?,enabled=?,sort_order=? WHERE id=?",
            params![
                item.display_name,
                item.enabled,
                item.sort_order,
                item.dictionary_id
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

struct CatalogRow {
    item: PortableDictionaryV1,
    entry_count: i64,
    imported_at: i64,
}

fn catalog_rows(db: &Connection, root: &Path, for_export: bool) -> Result<Vec<CatalogRow>> {
    ensure_schema(db)?;
    let mut q = db.prepare(
        "WITH ids AS (SELECT id FROM dictionaries UNION SELECT id FROM dictionary_catalog_v1)
         SELECT ids.id,coalesce(d.name,c.display_name),coalesce(m.source_name,c.source_name),
                coalesce(d.format,c.format),
                coalesce(d.enabled,c.enabled),coalesce(d.sort_order,c.sort_order),
                d.relative_path,d.word_count,d.created_at,c.byte_size,c.content_digest
         FROM ids LEFT JOIN dictionaries d ON d.id=ids.id
         LEFT JOIN dictionary_manifest_cache m ON m.id=d.id
         LEFT JOIN dictionary_catalog_v1 c ON c.id=ids.id ORDER BY 6,1",
    )?;
    let mut rows = q.query([])?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let name: String = row.get(1)?;
        let label = name
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| safe_label(s))
            .unwrap_or("Dictionary");
        let mut item = PortableDictionaryV1 {
            dictionary_id: id.clone(),
            display_name: label.to_owned(),
            source_name: row
                .get::<_, Option<String>>(2)?
                .filter(|s| safe_label(s))
                .unwrap_or_else(|| label.to_owned()),
            format: row.get(3)?,
            enabled: row.get(4)?,
            sort_order: row.get(5)?,
            installed_locally: false,
            byte_size: row.get::<_, Option<u64>>(9)?.unwrap_or_default(),
            content_digest: row.get::<_, Option<String>>(10)?.unwrap_or_default(),
        };
        if let Some(rel) = row.get::<_, Option<String>>(6)? {
            ensure!(rel == format!("dictionaries/{id}"), "unsafe_dictionary");
            let dir = folder(root, &id)?;
            if dir.join("index.sqlite").is_file() {
                let manifest = Manifest::scan(root, &rel)?;
                item.content_digest = if for_export {
                    manifest.digest()?
                } else {
                    manifest.list_digest(db, &id)?
                };
                item.byte_size = manifest.bytes;
                item.installed_locally = true;
            }
        }
        if for_export {
            if item.content_digest.is_empty() {
                continue; // Missing local files with no known catalog digest.
            }
            item.validate()?;
        }
        result.push(CatalogRow {
            item,
            entry_count: row.get::<_, Option<i64>>(7)?.unwrap_or_default(),
            imported_at: row.get::<_, Option<i64>>(8)?.unwrap_or_default(),
        });
    }
    Ok(result)
}

pub fn export_catalog(db: &Connection, root: &Path) -> Result<Vec<PortableDictionaryV1>> {
    Ok(catalog_rows(db, root, true)?
        .into_iter()
        .map(|row| row.item)
        .collect())
}

pub fn list_merged(db: &Connection, root: &Path) -> Result<Vec<Value>> {
    Ok(catalog_rows(db, root, false)?.into_iter().map(|row| {
        let d = row.item;
        json!({
            "id": d.dictionary_id, "name": d.display_name, "format": d.format,
            "sourceName": d.source_name, "contentDigest": d.content_digest, "byteSize": d.byte_size,
            "entryCount": row.entry_count, "enabled": d.enabled, "sortOrder": d.sort_order,
            "state": if d.installed_locally { "ready" } else { "needs_reimport" },
            "installedLocally": d.installed_locally, "importedAt": row.imported_at,
        })
    }).collect())
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    #[test]
    fn extension_catalog_is_visible_without_installing_files() -> Result<()> {
        use ps_sync_byos::extensions::{self, ExtensionPolicy};
        let a = Connection::open_in_memory()?;
        let b = Connection::open_in_memory()?;
        let item = PortableDictionaryV1 {
            dictionary_id: "dict".into(),
            display_name: "Words".into(),
            source_name: "Words".into(),
            format: "tsv".into(),
            enabled: true,
            sort_order: 4,
            installed_locally: false,
            byte_size: 3,
            content_digest: "a".repeat(64),
        };
        apply_catalog(&a, &[item])?;
        let policy = ExtensionPolicy::default();
        extensions::apply_extensions(&b, extensions::export_extensions(&a, policy)?, policy)?;
        let list = list_merged(&b, Path::new("."))?;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["state"], "needs_reimport");
        assert_eq!(list[0]["name"], "Words");
        assert_eq!(list[0]["installedLocally"], false);
        Ok(())
    }

    #[test]
    fn digest_is_framed_sorted_and_independent_of_import_folder() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        for (id, names) in [("one", ["a", "sub/b"]), ("two", ["sub/b", "a"])] {
            fs::create_dir_all(root.join(id).join("sub"))?;
            for name in names {
                fs::write(root.join(id).join(name), name.as_bytes())?;
            }
        }
        let first = file_manifest_digest(root, "one")?;
        assert_eq!(first.0, 6);
        assert_eq!(first.1.len(), 64);
        assert_eq!(first, file_manifest_digest(root, "two")?);
        fs::write(root.join("two/sub/b"), b"sub/c")?;
        assert_ne!(first, file_manifest_digest(root, "two")?);
        for bad in ["../one", "/one", "one/../two", "one\\sub", ""] {
            assert!(file_manifest_digest(root, bad).is_err());
        }
        Ok(())
    }

    #[test]
    fn catalog_only_rows_cannot_publish_files_or_replace_installation_paths() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        let db = Connection::open_in_memory()?;
        let input = root.join("sample.tsv");
        fs::write(&input, "sample\tdefinition\n")?;
        let id = import(&db, root, &[input], "Glossary")?;
        let mut entries = export_catalog(&db, root)?;
        let wire = serde_json::to_value(&entries)?;
        assert_eq!(wire[0]["sourceName"], "sample.tsv");
        assert_eq!(wire[0]["displayName"], "Glossary");
        assert!(wire[0].get("relativePath").is_none());
        assert!(!wire.to_string().contains("dictionaries/"));
        assert_eq!(wire[0]["installedLocally"], true);
        let mut remote = entries[0].clone();
        remote.dictionary_id = uuid::Uuid::new_v4().to_string();
        remote.sort_order = 1;
        entries[0].enabled = false;
        entries[0].installed_locally = false;
        entries.push(remote.clone());
        apply_catalog(&db, &entries)?;
        let merged = list_merged(&db, root)?;
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0]["state"], "ready");
        assert_eq!(merged[0]["enabled"], false);
        assert_eq!(merged[1]["state"], "needs_reimport");
        assert_eq!(merged[1]["installedLocally"], false);
        assert_eq!(list(&db)?.len(), 1);
        let rel: String = db.query_row(
            "SELECT relative_path FROM dictionaries WHERE id=?",
            [&id],
            |r| r.get(0),
        )?;
        assert_eq!(rel, format!("dictionaries/{id}"));
        assert!(!folder(root, &remote.dictionary_id)?.exists());
        configure(
            &db,
            &[(remote.dictionary_id.clone(), true, 0), (id, true, 1)],
        )?;
        assert!(!export_catalog(&db, root)?[0].installed_locally);
        remove(&db, root, &remote.dictionary_id)?;
        assert_eq!(list_merged(&db, root)?.len(), 1);
        Ok(())
    }

    #[test]
    fn invalid_catalog_rolls_back_all_entries() -> Result<()> {
        let db = Connection::open_in_memory()?;
        let root = tempfile::tempdir()?;
        let good = PortableDictionaryV1 {
            dictionary_id: "first".into(),
            display_name: "Dictionary".into(),
            source_name: "sample.tsv".into(),
            format: "tsv".into(),
            byte_size: 12,
            content_digest: "a".repeat(64),
            enabled: true,
            sort_order: 0,
            installed_locally: true,
        };
        let mut bad = good.clone();
        bad.dictionary_id = "second".into();
        bad.source_name = "../file".into();
        assert!(apply_catalog(&db, &[good, bad]).is_err());
        assert!(list_merged(&db, root.path())?.is_empty());
        Ok(())
    }
}
