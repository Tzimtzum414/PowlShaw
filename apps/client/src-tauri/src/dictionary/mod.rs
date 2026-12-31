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
use serde_json::{Value, json};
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
    let (kind, encoding) = if let Some(p) = files.iter().find(|f| ext(f) == "ifo") {
        ("stardict", stardict::build(&tx, dir, &files, p)?)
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
        ("mdict", encoding)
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
        (fmt, String::new())
    };
    tx.execute("INSERT INTO info VALUES(?,?)", params![kind, encoding])?;
    tx.execute_batch("CREATE INDEX lookup_word ON words(resource,word_fold);")?;
    let n: i64 = tx.query_row("SELECT count(*) FROM words WHERE resource=0", [], |r| {
        r.get(0)
    })?;
    ensure!(n > 0, "empty_dictionary");
    tx.commit()?;
    drop(index);
    fs::rename(stage.path(), &dest)?;
    if let Err(err) = db.execute(
        "INSERT INTO dictionaries(id,name,format,relative_path,sort_order,word_count,created_at)
        SELECT ?,?,?,?,coalesce(max(sort_order)+1,0),?,unixepoch()*1000 FROM dictionaries",
        params![id, name, kind, format!("dictionaries/{id}"), n],
    ) {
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
    let existing = list(&tx)?;
    let existing_ids: HashSet<String> = existing
        .iter()
        .filter_map(|v| v["id"].as_str().map(str::to_owned))
        .collect();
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
        ensure!(
            tx.execute(
                "UPDATE dictionaries SET enabled=?, sort_order=? WHERE id=?",
                params![*enabled, i as i64, id]
            )? == 1,
            "dictionary_not_found"
        );
    }
    tx.commit()?;
    Ok(())
}
pub fn remove(db: &Connection, root: &Path, id: &str) -> Result<()> {
    let dir = folder(root, id)?;
    let tx = db.unchecked_transaction()?;
    ensure!(
        tx.execute("DELETE FROM dictionaries WHERE id=?", [id])? == 1,
        "dictionary_not_found"
    );
    if dir.exists() {
        fs::remove_dir_all(dir)?;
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
