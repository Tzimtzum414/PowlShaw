use crate::{
    commands::{Client, text},
    reader,
};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use ps_reader_host::{Loader, Resource};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::{NamedTempFile, TempPath};
use uuid::Uuid;

#[derive(Default)]
pub struct DeviceFonts {
    catalog: Mutex<Registry>,
    transfers: Mutex<HashMap<Uuid, (u64, Sha256)>>,
    cleanup: Mutex<Cleanup>,
}

#[derive(Default)]
struct Cleanup {
    running: bool,
    again: bool,
}

pub fn picker_report(mut report: V) -> Result<V> {
    let fonts = report["fonts"].as_array_mut().context("picker fonts")?;
    let count = fonts.len();
    fonts.retain(|font| font["duplicate"] != true);
    let skipped = count - fonts.len();
    if skipped > 0 {
        report["skippedDuplicates"] = json!(skipped);
    }
    Ok(report)
}

fn decode(encoded: &str, limit: usize) -> Result<Vec<u8>> {
    ensure!(encoded.len() <= limit.div_ceil(3) * 4);
    let bytes = STANDARD.decode(encoded)?;
    ensure!(!bytes.is_empty() && bytes.len() <= limit);
    Ok(bytes)
}
fn clean_name(name: &str) -> String {
    let name = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = name
        .chars()
        .filter(|c| c.is_alphanumeric() || " .-_()".contains(*c))
        .take(72)
        .collect();
    let clean = clean.trim_matches([' ', '.']);
    let base = clean.split('.').next().unwrap_or("").to_ascii_uppercase();
    if clean.is_empty()
        || matches!(base.as_str(), "CON" | "NUL" | "PRN" | "AUX")
        || ((base.starts_with("COM") || base.starts_with("LPT"))
            && base.len() == 4
            && base.as_bytes()[3].is_ascii_digit())
    {
        "PowlShaw".into()
    } else {
        clean.into()
    }
}
pub fn png(filename: &str, encoded: &str) -> Result<(String, Vec<u8>)> {
    let bytes = decode(encoded, 16 << 20)?;
    ensure!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    let stem = Path::new(filename)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    Ok((format!("{}.png", clean_name(stem)), bytes))
}
const MAX_FONT_BYTES: u64 = 96 << 20;
const TTF_MAGICS: &[[u8; 4]] = &[*b"\x00\x01\x00\x00", *b"true", *b"typ1"];
const OTF_MAGICS: &[[u8; 4]] = &[*b"OTTO", *b"\x00\x01\x00\x00"];
const WOFF_MAGICS: &[[u8; 4]] = &[*b"wOFF"];
const WOFF2_MAGICS: &[[u8; 4]] = &[*b"wOF2"];
const TTC_MAGICS: &[[u8; 4]] = &[*b"ttcf"];

fn font_format(ext: &str) -> Result<(&'static str, &'static [[u8; 4]])> {
    match ext {
        "ttf" => Ok(("font/ttf", TTF_MAGICS)),
        "otf" => Ok(("font/otf", OTF_MAGICS)),
        "woff" => Ok(("font/woff", WOFF_MAGICS)),
        "woff2" => Ok(("font/woff2", WOFF2_MAGICS)),
        "ttc" => Ok(("font/collection", TTC_MAGICS)),
        _ => anyhow::bail!("font format"),
    }
}

fn check_font_header(ext: &str, bytes: &[u8]) -> Result<&'static str> {
    let (mime, signatures) = font_format(ext)?;
    ensure!(
        signatures.iter().any(|magic| bytes.starts_with(magic)),
        "invalid font header"
    );
    Ok(mime)
}

fn font_dir(c: &Client) -> Result<PathBuf> {
    let dir = c.personal.dir.join("fonts");
    ensure!(c.personal.scope == "device" && c.personal.dir.symlink_metadata()?.is_dir());
    ensure!(dir.symlink_metadata()?.is_dir());
    Ok(dir)
}

// Check the signature before parsing metadata or loading a face.
fn open_font(path: &Path, ext: &str) -> Result<(File, u64, &'static str)> {
    ensure!(path.symlink_metadata()?.is_file());
    let mut file = File::open(path)?;
    let metadata = file.metadata()?;
    let len = metadata.len();
    ensure!(
        metadata.is_file() && (12..=MAX_FONT_BYTES).contains(&len),
        "invalid font size"
    );
    let mut header = [0; 4];
    file.read_exact(&mut header)?;
    let mime = check_font_header(ext, &header)?;
    file.rewind()?;
    Ok((file, len, mime))
}

fn named_file(name: &str) -> Result<(String, String)> {
    let (stem, ext) = name.rsplit_once('.').context("extension")?;
    ensure!(ext.len() <= 8 && ext.bytes().all(|b| b.is_ascii_alphanumeric()));
    Ok((clean_name(stem), ext.to_ascii_lowercase()))
}

const IDENTITY_VERSION: u32 = 2;

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn ids(value: &V) -> Result<Vec<&str>> {
    value
        .as_array()
        .context("font ids")?
        .iter()
        .map(|v| v.as_str().filter(|s| valid_id(s)).context("font id"))
        .collect()
}

fn display_leaf(filename: &str) -> &str {
    filename.rsplit(['/', '\\']).next().unwrap_or_default()
}

fn hint(leaf: &str, safe: &str) -> String {
    if leaf.is_empty()
        || leaf.len() > 512
        || leaf.contains(['/', '\\'])
        || leaf.chars().any(char::is_control)
    {
        safe.into()
    } else {
        leaf.into()
    }
}

#[derive(serde::Serialize, serde::Deserialize, Clone, PartialEq, Eq)]
struct Stamp {
    bytes: u64,
    mtime: u64,
    created: Option<u64>,
    #[cfg(unix)]
    inode: u64,
}

fn stamp(path: &Path) -> Result<Stamp> {
    let meta = path.symlink_metadata()?;
    ensure!(meta.is_file() && (12..=MAX_FONT_BYTES).contains(&meta.len()));
    let nanos = |time: std::time::SystemTime| {
        time.duration_since(std::time::UNIX_EPOCH)
            .ok()
            .and_then(|d| u64::try_from(d.as_nanos()).ok())
    };
    Ok(Stamp {
        bytes: meta.len(),
        mtime: nanos(meta.modified()?).context("font mtime")?,
        created: meta.created().ok().and_then(nanos),
        #[cfg(unix)]
        inode: std::os::unix::fs::MetadataExt::ino(&meta),
    })
}

#[derive(serde::Serialize, serde::Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Physical {
    file_name: String,
    sha256: String,
    #[serde(flatten)]
    stamp: Stamp,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    identity_version: u32,
    display_leaf: String,
    #[serde(flatten)]
    file: Physical,
    mime: String,
    face_count: Option<u32>,
    raw_weight: Option<u16>,
    faces: Vec<V>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct PendingFile {
    path: String,
    file: Physical,
    keeper: Option<(String, Physical)>,
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn read_font(path: &Path, ext: &str) -> Result<Vec<u8>> {
    #[cfg(test)]
    FONT_READS.with(|n| n.set(n.get() + 1));
    let (mut file, len, _) = open_font(path, ext)?;
    let mut bytes = vec![0; len as usize];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

#[cfg(test)]
thread_local! {static FONT_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };}

impl Metadata {
    fn parse(path: &Path, filename: &str, leaf: &str, known: Option<String>) -> Result<Self> {
        let (_, ext) = named_file(filename)?;
        let before = stamp(path)?;
        let bytes = read_font(path, &ext)?;
        ensure!(stamp(path)? == before && before.bytes == bytes.len() as u64);
        let display_leaf = hint(leaf, filename);
        let faces = crate::system_fonts::faces_with_hint(&bytes, Some(&display_leaf));
        let raw_weight = faces.first().and_then(|face| face.raw_weight);
        let face_count = ttf_parser::fonts_in_collection(&bytes)
            .filter(|n| *n > 0)
            .or_else(|| (!faces.is_empty()).then_some(1));
        let faces = faces
            .into_iter()
            .map(|face| {
                let mut face = json!(face);
                if face["rawWeight"].is_null() {
                    face.as_object_mut().unwrap().remove("rawWeight");
                }
                face
            })
            .collect();
        Ok(Self {
            identity_version: IDENTITY_VERSION,
            display_leaf,
            file: Physical {
                file_name: filename.into(),
                sha256: known.unwrap_or_else(|| digest(&bytes)),
                stamp: before,
            },
            mime: font_format(&ext)?.0.into(),
            faces,
            face_count,
            raw_weight,
        })
    }

    fn descriptor(&self, id: &str, token: &str, aliases: &BTreeMap<String, String>) -> Result<V> {
        let (name, _) = named_file(&self.file.file_name)?;
        let mut data = self.faces.first().cloned().unwrap_or_else(|| {
            let fallback = crate::system_fonts::normalize_font_identity(
                "",
                Some(&self.display_leaf),
                "Regular",
                0,
                false,
            );
            json!({"family": format!("PowlShawCustom_{id}"),"familyGroup":fallback.family_group,
                "variantCode":fallback.variant_code, "variantLabel":fallback.variant_label,
                "weight":fallback.weight,"style":fallback.style,"italic":fallback.italic})
        });
        data["id"] = json!(id);
        data["name"] = json!(name);
        data["cssFamily"] = json!(format!("PowlShawCustom_{id}"));
        data["fileName"] = json!(self.file.file_name);
        data["url"] = json!(reader::url(token, "font"));
        data["bytes"] = json!(self.file.stamp.bytes);
        data["faces"] = json!(self.faces);
        if let Some(n) = self.face_count {
            data["faceCount"] = json!(n);
        }
        let old: Vec<_> = aliases
            .iter()
            .filter(|(_, to)| *to == id)
            .map(|(from, _)| from)
            .collect();
        if !old.is_empty() {
            data["aliasIds"] = json!(old);
        }
        Ok(data)
    }
}

type Registry = HashMap<String, LiveFont>;
struct LiveFont {
    token: String,
    file: Physical,
}

fn register(
    c: &Client,
    live: &mut Registry,
    id: &str,
    meta: &Metadata,
    aliases: &BTreeMap<String, String>,
) -> Result<V> {
    let slot = format!("font:{id}");
    if let Some(current) = live.get(&slot)
        && current.file == meta.file
        && c.host.has_session(&current.token)
    {
        return meta.descriptor(id, &current.token, aliases);
    }
    let dir = font_dir(c)?;
    let path = dir.join(format!("{id}_{}", meta.file.file_name));
    let (_, ext) = named_file(&meta.file.file_name)?;
    let file = meta.file.clone();
    let mime = meta.mime.clone();
    let loader: Loader = Box::new(move || {
        ensure!(dir.symlink_metadata()?.is_dir() && stamp(&path)? == file.stamp);
        let bytes = read_font(&path, &ext)?;
        ensure!(digest(&bytes) == file.sha256);
        Ok(Resource {
            mime: mime.clone(),
            bytes,
        })
    });
    let token = c
        .host
        .open_pages(&slot, HashMap::from([("font".into(), loader)]))?;
    let result = meta
        .descriptor(id, &token, aliases)
        .inspect_err(|_| c.host.close(&token))?;
    if let Some(old) = live.insert(
        slot,
        LiveFont {
            token,
            file: meta.file.clone(),
        },
    ) {
        c.host.close(&old.token);
    }
    Ok(result)
}

#[derive(Default)]
struct Catalog {
    entries: BTreeMap<String, Metadata>,
    aliases: BTreeMap<String, String>,
    retired: HashSet<String>,
    pending: HashMap<String, PendingFile>,
}

fn settings(p: &ps_db::Partition, pattern: &str) -> Result<Vec<(String, String)>> {
    Ok(p.db
        .prepare_cached("SELECT key,value FROM client_settings WHERE key GLOB ?")?
        .query_map([pattern], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?)
}

fn scan(c: &Client, dir: &Path) -> Result<Catalog> {
    let mut catalog = Catalog::default();
    let mut cache = HashMap::new();
    for (key, value) in settings(&c.personal, "font*:*")? {
        let Some((kind, id)) = key.split_once(':').filter(|(_, id)| valid_id(id)) else {
            continue;
        };
        match kind {
            "font" => {
                cache.insert(id.to_string(), value);
            }
            "font-alias" => {
                catalog
                    .aliases
                    .insert(id.into(), serde_json::from_str(&value)?);
            }
            "font-retired" => {
                catalog.retired.insert(id.into());
            }
            "font-pending" => {
                catalog
                    .pending
                    .insert(id.into(), serde_json::from_str(&value)?);
            }
            _ => {}
        }
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let Ok(leaf) = entry.file_name().into_string() else {
            continue;
        };
        let Some((id, filename)) = leaf.split_once('_') else {
            continue;
        };
        if !valid_id(id)
            || catalog.retired.contains(id)
            || catalog.aliases.contains_key(id)
            || catalog.pending.contains_key(id)
            || !entry.file_type()?.is_file()
        {
            continue;
        }
        ensure!(!catalog.entries.contains_key(id), "ambiguous font id");
        let path = entry.path();
        let Ok(info) = stamp(&path) else { continue };
        let cached = cache
            .get(id)
            .and_then(|raw| serde_json::from_str::<Metadata>(raw).ok());
        let meta = if let Some(meta) = cached.as_ref()
            && meta.identity_version == IDENTITY_VERSION
            && meta.file.file_name == filename
            && meta.file.stamp == info
        {
            cached.unwrap()
        } else {
            let Some(parsed) = Metadata::parse(&path, filename, filename, None).ok() else {
                continue;
            };
            let meta = if let Some(old) = cached
                && old.file.sha256 == parsed.file.sha256
                && old.file.file_name == filename
                && old.display_leaf != filename
            {
                Metadata::parse(&path, filename, &old.display_leaf, Some(parsed.file.sha256))?
            } else {
                parsed
            };
            crate::commands::set(&c.personal, &format!("font:{id}"), &json!(meta))?;
            meta
        };
        catalog.entries.insert(id.into(), meta);
    }
    Ok(catalog)
}

fn physical_path(dir: &Path, id: &str, file: &Physical) -> Result<PathBuf> {
    ensure!(valid_id(id) && !file.file_name.contains(['/', '\\', ':']));
    Ok(dir.join(format!("{id}_{}", file.file_name)))
}

fn verified(path: &Path, file: &Physical) -> Result<()> {
    ensure!(stamp(path)? == file.stamp, "font changed");
    let mut hash = Sha256::new();
    let mut input = File::open(path)?.take(MAX_FONT_BYTES + 1);
    let len = io::copy(&mut input, &mut hash)?;
    ensure!(len == file.stamp.bytes && format!("{:x}", hash.finalize()) == file.sha256);
    ensure!(stamp(path)? == file.stamp, "font changed");
    Ok(())
}

fn same_bytes(a: &Path, b: &Path, size: u64) -> Result<bool> {
    let (mut a, mut b) = (File::open(a)?, File::open(b)?);
    let (mut buf, mut other) = ([0; 16384], [0; 16384]);
    let mut left = size as usize;
    while left > 0 {
        let n = left.min(buf.len());
        a.read_exact(&mut buf[..n])?;
        b.read_exact(&mut other[..n])?;
        if buf[..n] != other[..n] {
            return Ok(false);
        }
        left -= n;
    }
    Ok(a.read(&mut buf)? == 0 && b.read(&mut other)? == 0)
}

fn verify_keeper(p: &ps_db::Partition, dir: &Path, id: &str, item: &PendingFile) -> Result<()> {
    use crate::commands::get;

    let Some((winner, keeper)) = &item.keeper else {
        return Ok(());
    };
    ensure!(winner != id && keeper.sha256 == item.file.sha256);
    let path = physical_path(dir, winner, keeper)?;
    if get(p, &format!("font-retired:{winner}"), V::Null)? != true {
        return verified(&path, keeper);
    }

    // Older transactions left the original keeper in pending rows. A retired
    // keeper without a redirect was explicitly removed. Consolidation flattens
    // all aliases to the final winner, which must still verify if it is live.
    let redirect = get(p, &format!("font-alias:{winner}"), V::Null)?;
    if redirect.is_null() {
        return Ok(());
    }
    let next = redirect.as_str().context("font alias")?;
    ensure!(valid_id(next) && next != winner && next != id);
    if get(p, &format!("font-retired:{next}"), V::Null)? == true {
        return Ok(());
    }
    let file: Physical = serde_json::from_value(get(p, &format!("font:{next}"), V::Null)?)?;
    ensure!(file.sha256 == item.file.sha256);
    verified(&physical_path(dir, next, &file)?, &file)
}

fn purge(p: &ps_db::Partition, id: &str, item: &PendingFile) -> Result<()> {
    let dir = p.dir.join("fonts");
    ensure!(
        p.scope == "device"
            && p.dir.symlink_metadata()?.is_dir()
            && dir.symlink_metadata()?.is_dir()
    );
    let path = physical_path(&dir, id, &item.file)?;
    ensure!(path.file_name().and_then(|s| s.to_str()) == Some(item.path.as_str()));
    match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
        Ok(_) => {
            verify_keeper(p, &dir, id, item)?;
            verified(&path, &item.file)?;
            fs::remove_file(&path)?;
        }
    }
    p.db.execute(
        "DELETE FROM client_settings WHERE key=?",
        [format!("font-pending:{id}")],
    )?;
    Ok(())
}

fn cleanup_pass(dir: &Path) -> Result<bool> {
    let p = ps_db::Partition::attach_worker(dir, "device")?;
    let mut done = true;
    for (key, value) in settings(&p, "font-pending:*")? {
        let item = serde_json::from_str(&value)?;
        done &= purge(&p, &key["font-pending:".len()..], &item).is_ok();
    }
    Ok(done)
}

// Pending jobs survive process exit and Windows handles that deny deletion.
// Each pass holds no transaction while hashing, unlinking or backing off.
pub(crate) fn schedule_cleanup(device: &Arc<DeviceFonts>, dir: &Path) {
    let mut state = device.cleanup.lock().unwrap();
    if state.running {
        state.again = true;
        return;
    }
    state.running = true;
    let dir = dir.to_owned();
    let fonts = device.clone();
    if std::thread::Builder::new()
        .name("font-cleanup".into())
        .spawn(move || {
            loop {
                for delay in [0, 100, 500] {
                    if delay != 0 {
                        std::thread::sleep(Duration::from_millis(delay));
                    }
                    let _gate = fonts.catalog.lock().unwrap();
                    if cleanup_pass(&dir).unwrap_or(false) {
                        break;
                    }
                }
                let mut state = fonts.cleanup.lock().unwrap();
                if !std::mem::take(&mut state.again) {
                    state.running = false;
                    break;
                }
            }
        })
        .is_err()
    {
        state.running = false;
    }
}

fn retire(
    c: &Client,
    live: &mut Registry,
    catalog: &mut Catalog,
    targets: &[&str],
    redirects: &HashMap<String, String>,
) -> Result<()> {
    let dir = font_dir(c)?;
    let mut rows = HashMap::new();
    let mut aliases = catalog.aliases.clone();
    for &id in targets {
        let file = &catalog.entries.get(id).context("unknown font")?.file;
        let path = physical_path(&dir, id, file)?;
        verified(&path, file)?;
        let keeper = if let Some(winner) = redirects.get(id) {
            let other = &catalog.entries[winner].file;
            let survivor = physical_path(&dir, winner, other)?;
            verified(&survivor, other)?;
            ensure!(file.sha256 == other.sha256 && same_bytes(&path, &survivor, file.stamp.bytes)?);
            for to in aliases.values_mut() {
                if to == id {
                    to.clone_from(winner);
                }
            }
            aliases.insert(id.into(), winner.clone());
            Some((winner.clone(), other.clone()))
        } else {
            None
        };
        let item = PendingFile {
            path: format!("{id}_{}", file.file_name),
            file: file.clone(),
            keeper,
        };
        rows.insert(id, item);
    }

    let tx = c.personal.db.unchecked_transaction()?;
    for &id in targets {
        let item = &rows[id];
        tx.execute(
            "DELETE FROM client_settings WHERE key=?",
            [format!("font:{id}")],
        )?;
        tx.execute(
            "INSERT INTO client_settings VALUES(?, 'true')",
            [format!("font-retired:{id}")],
        )?;
        tx.execute(
            "INSERT INTO client_settings VALUES(?,?)",
            rusqlite::params![format!("font-pending:{id}"), serde_json::to_string(item)?],
        )?;
    }
    // Only dependents of these exact IDs inherit the replacement (or None
    // for explicit removal). Keep their own path, stamp and digest intact.
    for (id, pending) in &catalog.pending {
        if let Some((keeper, _)) = &pending.keeper
            && let Some(retiring) = rows.get(keeper.as_str())
        {
            let updated = PendingFile {
                keeper: retiring.keeper.clone(),
                ..pending.clone()
            };
            tx.execute(
                "UPDATE client_settings SET value=? WHERE key=?",
                rusqlite::params![
                    serde_json::to_string(&updated)?,
                    format!("font-pending:{id}")
                ],
            )?;
        }
    }
    for (from, to) in &aliases {
        if catalog.aliases.get(from) != Some(to) {
            tx.execute(
                "INSERT OR REPLACE INTO client_settings VALUES(?,?)",
                rusqlite::params![format!("font-alias:{from}"), serde_json::to_string(to)?],
            )?;
        }
    }
    tx.commit()?;
    catalog.aliases = aliases;
    let mut tokens = Vec::new();
    for &id in targets {
        catalog.entries.remove(id);
        if let Some(slot) = live.remove(&format!("font:{id}")) {
            tokens.push(slot.token);
        }
    }
    c.host.close_many(tokens.iter().map(String::as_str));
    schedule_cleanup(&c.sessions.fonts, &c.personal.dir);
    Ok(())
}

fn consolidate(
    c: &Client,
    live: &mut Registry,
    catalog: &mut Catalog,
    preferred: &[&str],
) -> Result<()> {
    let mut winners = HashMap::new();
    let mut redirects = HashMap::new();
    let ranks: HashMap<_, _> = preferred
        .iter()
        .enumerate()
        .rev()
        .map(|(i, id)| (*id, i))
        .collect();
    let mut entries: Vec<_> = catalog.entries.iter().collect();
    entries.sort_by_key(|(id, m)| {
        (
            ranks.get(id.as_str()).copied().unwrap_or(usize::MAX),
            m.file.stamp.mtime,
        )
    });
    for (id, m) in entries {
        let key = (&m.file.sha256, m.file.stamp.bytes);
        if let Some(winner) = winners.get(&key) {
            redirects.insert(id.clone(), String::clone(winner));
        } else {
            winners.insert(key, id.clone());
        }
    }
    let targets: Vec<_> = redirects.keys().map(String::as_str).collect();
    if !targets.is_empty() {
        retire(c, live, catalog, &targets, &redirects)?;
    }
    Ok(())
}

fn publish(c: &Client, filename: &str, tmp: TempPath, total: u64, hash: Sha256) -> Result<V> {
    let dir = font_dir(c)?;
    let leaf = display_leaf(filename);
    let (name, ext) = named_file(leaf)?;
    let filename = format!("{name}.{ext}");
    let hash = format!("{:x}", hash.finalize());
    let meta = Metadata::parse(&tmp, &filename, leaf, Some(hash))?;
    ensure!(meta.file.stamp.bytes == total, "incomplete font");
    let mut live = c.sessions.fonts.catalog.lock().unwrap();
    let catalog = scan(c, &dir)?;
    for (id, other) in &catalog.entries {
        if other.file.stamp.bytes == total && other.file.sha256 == meta.file.sha256 {
            let path = physical_path(&dir, id, &other.file)?;
            ensure!(same_bytes(&tmp, &path, total)?, "font content changed");
            let mut result = register(c, &mut live, id, other, &catalog.aliases)?;
            result["duplicate"] = json!(true);
            return Ok(result);
        }
    }
    for (id, item) in &catalog.pending {
        if item.file.sha256 == meta.file.sha256 {
            purge(&c.personal, id, item)?;
        }
    }
    let id = Uuid::new_v4().simple().to_string();
    let path = physical_path(&dir, &id, &meta.file)?;
    tmp.persist_noclobber(&path)?;
    let slot = format!("font:{id}");
    let result = (|| {
        let descriptor = register(c, &mut live, &id, &meta, &catalog.aliases)?;
        crate::commands::set(&c.personal, &slot, &json!(meta))?;
        Ok(descriptor)
    })();
    if result.is_err() {
        if let Some(entry) = live.remove(&slot) {
            c.host.close(&entry.token);
        }
        let _ = fs::remove_file(path);
    }
    result
}

fn copy_font(c: &Client, filename: &str, input: impl Read, expected: Option<u64>) -> Result<V> {
    let dir = font_dir(c)?;
    let mut tmp = NamedTempFile::new_in(&dir)?;
    let mut input = input.take(MAX_FONT_BYTES + 1);
    let mut hash = Sha256::new();
    let mut buf = [0; 32768];
    let mut copied = 0;
    loop {
        let n = input.read(&mut buf)?;
        if n == 0 {
            break;
        }
        copied += n as u64;
        ensure!(copied <= MAX_FONT_BYTES, "invalid font size");
        tmp.write_all(&buf[..n])?;
        hash.update(&buf[..n]);
    }
    ensure!(
        expected.is_none_or(|len| copied == len),
        "font size changed"
    );
    tmp.as_file().sync_all()?;
    publish(c, filename, tmp.into_temp_path(), copied, hash)
}

#[cfg(any(target_os = "android", test))]
pub(crate) fn import_font_stream(c: &mut Client, filename: &str, file: File) -> Result<V> {
    let (_, ext) = named_file(filename)?;
    font_format(&ext)?;
    copy_font(c, filename, file, None)
}

/// Import an absolute local file selected by the native picker.
pub fn fonts_import_from_path(c: &mut Client, path_str: &str) -> Result<V> {
    let path = Path::new(path_str);
    ensure!(path.is_absolute(), "local font path required");
    #[cfg(windows)]
    ensure!(
        matches!(path.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    );
    let filename = path
        .file_name()
        .and_then(|f| f.to_str())
        .context("filename")?;
    let (_, ext) = named_file(filename)?;
    let (file, len, _) = open_font(path, &ext)?;
    copy_font(c, filename, file, Some(len))
}

pub fn fonts(c: &mut Client, command: &str, args: &V) -> Result<V> {
    match command {
        "fonts_import_from_path" => return fonts_import_from_path(c, text(args, "path")?),
        "fonts_import_chunk" => return fonts_import_chunk(c, args),
        "fonts_import_custom" => {
            let filename = text(args, "filename")?;
            let (_, ext) = named_file(filename)?;
            let bytes = decode(text(args, "base64Font")?, MAX_FONT_BYTES as usize)?;
            check_font_header(&ext, &bytes)?;
            return copy_font(c, filename, bytes.as_slice(), Some(bytes.len() as u64));
        }
        "fonts_list_custom" | "fonts_remove_custom" | "fonts_remove_custom_batch" => {}
        _ => anyhow::bail!("unknown font"),
    }
    let dir = font_dir(c)?;
    let preferred = args.get("preferredIds").map(ids).transpose()?;
    let targets = match command {
        "fonts_remove_custom" => vec![text(args, "id")?],
        "fonts_remove_custom_batch" => ids(&args["ids"])?,
        _ => Vec::new(),
    };
    if command != "fonts_list_custom" {
        ensure!(
            !targets.is_empty()
                && targets.iter().all(|id| valid_id(id))
                && targets.iter().collect::<HashSet<_>>().len() == targets.len(),
            "font ids"
        );
    } else {
        let _transfers = c.sessions.fonts.transfers.lock().unwrap();
        prune_abandoned_drops(&dir);
    }
    let mut live = c.sessions.fonts.catalog.lock().unwrap();
    let mut catalog = scan(c, &dir)?;
    if !targets.is_empty() {
        retire(c, &mut live, &mut catalog, &targets, &HashMap::new())?;
        return Ok(if command == "fonts_remove_custom" {
            V::Null
        } else {
            json!({"removedIds":targets,"pendingCleanup":targets.len()})
        });
    }
    if let Some(preferred) = preferred {
        consolidate(c, &mut live, &mut catalog, &preferred)?;
    }
    if !catalog.pending.is_empty() {
        schedule_cleanup(&c.sessions.fonts, &c.personal.dir);
    }
    let mut result = Vec::new();
    for (id, meta) in &catalog.entries {
        result.push(register(c, &mut live, id, meta, &catalog.aliases)?);
    }
    result.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    Ok(V::Array(result))
}

const DROP_TTL: Duration = Duration::from_secs(24 * 60 * 60);

// A transfer owns one ordinary file. Never descend into a link, a subdirectory
// or an unexpected group of files. Appending chunks updates the file's mtime.
fn clear_drop(dir: &Path, stale_only: bool) -> Result<()> {
    let metadata = dir.symlink_metadata()?;
    ensure!(metadata.is_dir());
    let mut entries = fs::read_dir(dir)?;
    let entry = entries.next().transpose()?;
    ensure!(entries.next().is_none());
    drop(entries);
    if let Some(entry) = &entry {
        ensure!(entry.file_type()?.is_file());
    }
    if stale_only {
        let modified = match &entry {
            Some(entry) => entry.metadata()?.modified()?,
            None => metadata.modified()?,
        };
        if modified.elapsed()? < DROP_TTL {
            return Ok(());
        }
    }
    if let Some(entry) = entry {
        fs::remove_file(entry.path())?;
    }
    fs::remove_dir(dir)?;
    Ok(())
}

pub(crate) fn prune_abandoned_drops(root: &Path) {
    if root.is_symlink() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if let Some(id) = name.to_str().and_then(|name| name.strip_prefix("drop-"))
            && id.len() == 32
            && id.bytes().all(|c| c.is_ascii_hexdigit())
        {
            let _ = clear_drop(&entry.path(), true);
        }
    }
}

fn with_drop<T>(
    root: &Path,
    transfer: Option<Uuid>,
    offset: u64,
    write: impl FnOnce(&Path) -> Result<Option<T>>,
) -> Result<Option<T>> {
    let dir = root.join(format!(
        "drop-{}",
        transfer.unwrap_or_else(Uuid::new_v4).simple()
    ));
    if offset == 0 {
        // On an ID collision the existing transfer belongs to another request.
        fs::create_dir(&dir)?;
    }
    ensure!(dir.symlink_metadata()?.is_dir());
    let result = write(&dir);
    if !matches!(result, Ok(None)) {
        let _ = clear_drop(&dir, false);
    }
    result
}

fn append_chunk(path: &Path, offset: u64, bytes: &[u8]) -> Result<File> {
    if offset != 0 {
        ensure!(path.symlink_metadata()?.is_file());
    }
    let mut out = File::options()
        .create_new(offset == 0)
        .append(true)
        .open(path)?;
    ensure!(out.metadata()?.len() == offset);
    out.write_all(bytes)?;
    Ok(out)
}

/// Append up to 4 MiB of decoded data. Reuse the UUID, filename and total;
/// the result is null until the final chunk publishes the font descriptor.
pub fn fonts_import_chunk(c: &mut Client, args: &V) -> Result<V> {
    let root = font_dir(c)?;
    let offset = args["offset"].as_u64().context("offset")?;
    let transfer = Uuid::parse_str(text(args, "transferId")?)?;
    let mut transfers = c.sessions.fonts.transfers.lock().unwrap();
    if offset == 0 {
        prune_abandoned_drops(&root);
    }
    let font = with_drop(&root, Some(transfer), offset, |dir| {
        let filename = text(args, "filename")?;
        let leaf = display_leaf(filename);
        let (_, ext) = named_file(leaf)?;
        font_format(&ext)?;
        let total = args["total"].as_u64().context("total")?;
        ensure!(
            (12..=MAX_FONT_BYTES).contains(&total) && offset < total,
            "invalid font size"
        );
        let bytes = decode(text(args, "base64")?, 4 << 20)?;
        ensure!(bytes.len() as u64 <= total - offset, "invalid font chunk");
        if offset == 0 && bytes.len() >= 4 {
            check_font_header(&ext, &bytes)?;
        }
        // Bind even names which collapse to the same sanitized disk leaf.
        let path = dir.join(format!("{total}_{}", digest(leaf.as_bytes())));
        let mut hash = Sha256::new();
        if offset != 0 {
            ensure!(path.symlink_metadata()?.is_file() && path.metadata()?.len() == offset);
            if let Some((_, existing)) = transfers
                .remove(&transfer)
                .filter(|(len, _)| *len == offset)
            {
                hash = existing;
            } else {
                ensure!(io::copy(&mut File::open(&path)?.take(offset), &mut hash)? == offset);
            }
        }
        let out = append_chunk(&path, offset, &bytes)?;
        hash.update(&bytes);
        let next = offset + bytes.len() as u64;
        if next != total {
            if transfers.len() >= 128 {
                transfers.clear();
            }
            transfers.insert(transfer, (next, hash));
            return Ok(None);
        }
        out.sync_all()?;
        drop(out);
        publish(c, filename, TempPath::try_from_path(path)?, total, hash).map(Some)
    })?;
    Ok(font.unwrap_or(V::Null))
}

fn import_chunk(p: &mut ps_db::Partition, file: &V) -> Result<Option<String>> {
    let offset = file["offset"].as_u64().unwrap_or(0);
    let transfer = file["transferId"]
        .as_str()
        .map(Uuid::parse_str)
        .transpose()?;
    with_drop(&p.dir.clone(), transfer, offset, |dir| {
        let raw_name = text(file, "filename")?;
        let (stem, ext) = raw_name
            .rsplit_once('.')
            .filter(|(_, ext)| {
                ext.len() <= 12 && ext.bytes().all(|b| b.is_ascii_alphanumeric()) && !ext.is_empty()
            })
            .unwrap_or((raw_name, "bin"));
        let path = dir.join(format!("{}.{}", clean_name(stem), ext.to_ascii_lowercase()));
        let bytes = decode(text(file, "base64")?, 4 << 20)?;
        let total = file["total"].as_u64().unwrap_or(bytes.len() as u64);
        ensure!(
            offset <= total && total <= ps_importer::MAX && bytes.len() as u64 <= total - offset,
            "import_file_too_large"
        );
        let complete = offset + bytes.len() as u64 == total;
        ensure!(complete || transfer.is_some(), "missing transfer ID");
        drop(append_chunk(&path, offset, &bytes)?);
        if complete {
            ps_importer::import_with_options(
                p,
                &path,
                ps_importer::ImportOptions {
                    mode: ps_importer::Mode::Copy,
                    explicit: true,
                    defer_fts: true,
                },
            )
        } else {
            Ok(None)
        }
    })
}

/// WebView drops supply bytes, never trusted filesystem paths. Chunks keep
/// the IPC body bounded even at the importer's full book size limit.
pub fn import_files(p: &mut ps_db::Partition, files: &V) -> Result<crate::native::Picked> {
    ensure!(p.scope == "device" && !p.dir.is_symlink());
    let files = files.as_array().context("files")?;
    if files
        .iter()
        .any(|file| file["offset"].as_u64().unwrap_or(0) == 0)
    {
        prune_abandoned_drops(&p.dir);
    }
    let mut batch = crate::native::Picked::default();
    for file in files {
        // A pending chunk isn't an imported book. Single-chunk callers expect a rejected
        // invocation on failure, while a multi-file request needs every individual error.
        if let Some(result) = import_chunk(p, file).transpose() {
            let name = file["filename"].as_str().unwrap_or("");
            match result {
                Err(error) if files.len() > 1 => batch.failures.push(json!({
                    "name": name, "code": crate::library_ops::classify_import_error(&error)
                })),
                result => batch.record(name, result, files.len() == 1)?,
            }
        }
    }
    Ok(batch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn font_signatures_match_their_extensions() -> Result<()> {
        for (ext, magic, mime) in [
            ("ttf", b"\x00\x01\x00\x00", "font/ttf"),
            ("ttf", b"true", "font/ttf"),
            ("ttf", b"typ1", "font/ttf"),
            ("otf", b"OTTO", "font/otf"),
            ("otf", b"\x00\x01\x00\x00", "font/otf"),
            ("woff", b"wOFF", "font/woff"),
            ("woff2", b"wOF2", "font/woff2"),
            ("ttc", b"ttcf", "font/collection"),
        ] {
            assert_eq!(check_font_header(ext, magic)?, mime);
            assert!(check_font_header(ext, b"bad!").is_err());
        }
        assert!(check_font_header("woff2", b"wOFF").is_err());
        assert!(check_font_header("otf", b"true").is_err());
        assert!(check_font_header("bin", b"ttcf").is_err());
        assert_eq!(named_file("../霞鹜文楷.TTF")?.0, "霞鹜文楷");
        Ok(())
    }

    #[cfg(desktop)]
    fn font_client(root: &Path) -> Result<Client> {
        let personal = ps_db::Partition::open(&root.join("personal"), "device")?;
        crate::commands::prepare(&personal)?;
        Ok(Client {
            root: root.to_owned(),
            personal,
            account: None,
            vault: ps_keystore::native::SystemStore,
            host: Default::default(),
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: false,
        })
    }

    #[cfg(desktop)]
    #[test]
    fn font_picker_isolates_failures_and_persists_each_success() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        let paths = ["甲.ttf", "坏.otf", "空.ttf", "乙.woff2"].map(|name| root.path().join(name));
        for (path, bytes) in
            paths
                .iter()
                .zip([&b"true12345678"[..], b"bad!12345678", b"", b"wOF212345678"])
        {
            fs::write(path, bytes)?;
        }
        let report = crate::native::import_font_paths(&mut c, paths.into_iter().map(Ok));
        assert_eq!(report["fonts"][0]["name"], "甲");
        assert_eq!(report["fonts"][1]["name"], "乙");
        assert_eq!(report["failures"][0]["name"], "坏.otf");
        assert_eq!(report["failures"][1]["name"], "空.ttf");
        for font in report["fonts"].as_array().unwrap() {
            let key = format!("font:{}", font["id"].as_str().unwrap());
            assert!(
                c.host
                    .has_session(&c.sessions.fonts.catalog.lock().unwrap()[&key].token)
            );
            assert_eq!(
                crate::commands::get(&c.personal, &key, V::Null)?["fileName"],
                font["fileName"]
            );
        }
        assert_eq!(
            crate::native::import_font_paths(&mut c, std::iter::empty()),
            json!({"fonts":[],"failures":[]})
        );
        assert_eq!(fs::read_dir(font_dir(&c)?)?.count(), 2);
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn all_font_imports_survive_restart_and_keep_their_names() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        let path = root.path().join("霞鹜文楷.TTF");
        fs::write(&path, b"true12345678")?;
        let local = fonts_import_from_path(&mut c, path.to_str().unwrap())?;
        assert_eq!(local["name"], "霞鹜文楷");
        assert_eq!(local["fileName"], "霞鹜文楷.ttf");
        let web = fonts(
            &mut c,
            "fonts_import_custom",
            &json!({
                "filename": "Web.woff", "base64Font": STANDARD.encode(b"wOFF12345678")
            }),
        )?;
        let mut chunk = json!({"transferId":Uuid::new_v4().to_string(), "filename":"合辑.ttc",
            "offset":0, "total":12, "base64":STANDARD.encode(b"tt")});
        assert!(fonts_import_chunk(&mut c, &chunk)?.is_null());
        assert_eq!(
            fonts(&mut c, "fonts_list_custom", &json!({}))?
                .as_array()
                .unwrap()
                .len(),
            2
        );
        chunk["offset"] = json!(2);
        chunk["base64"] = json!(STANDARD.encode(b"cf12345678"));
        let collection = fonts_import_chunk(&mut c, &chunk)?;
        drop(c);

        let mut c = font_client(root.path())?;
        let list = fonts(&mut c, "fonts_list_custom", &json!({}))?;
        let list = list.as_array().unwrap();
        assert_eq!(list.len(), 3);
        for (before, mime) in [
            (local, "font/ttf"),
            (web, "font/woff"),
            (collection, "font/collection"),
        ] {
            let font = list.iter().find(|item| item["id"] == before["id"]).unwrap();
            for key in ["name", "family", "fileName", "bytes"] {
                assert_eq!(font[key], before[key]);
            }
            assert_eq!(font["bytes"], 12);
            assert_ne!(font["url"], before["url"]);
            let body = c.host.handle(font["url"].as_str().unwrap())?.body;
            assert_eq!(body.mime, mime);
            assert_eq!(body.bytes.len(), 12);
        }
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn all_routes_share_a_winner_and_cache_the_original_leaf() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        let bytes = b"true12345678";
        let path = root.path().join("file.ttf");
        fs::write(&path, bytes)?;
        let leaf = format!("{}W3（P）.ttf", "字".repeat(76));
        let first = fonts(
            &mut c,
            "fonts_import_custom",
            &json!({"filename":format!("a/b\\{leaf}"),"base64Font":STANDARD.encode(bytes)}),
        )?;
        let id = first["id"].as_str().unwrap();
        let record = crate::commands::get(&c.personal, &format!("font:{id}"), V::Null)?;
        assert_eq!(record["identityVersion"], 2);
        assert_eq!(record["displayLeaf"], leaf);
        assert_eq!(record["sha256"], digest(bytes));
        assert!(first.get("duplicate").is_none() && first.get("rawWeight").is_none());
        let chunk = json!({"transferId":Uuid::new_v4().to_string(),"filename":"b.ttf","offset":0,"total":12,"base64":STANDARD.encode(bytes)});
        for mut receipt in [
            fonts_import_from_path(&mut c, path.to_str().unwrap())?,
            import_font_stream(&mut c, "c.ttf", File::open(&path)?)?,
            fonts_import_chunk(&mut c, &chunk)?,
        ] {
            assert_eq!(
                receipt.as_object_mut().unwrap().remove("duplicate"),
                Some(json!(true))
            );
            assert_eq!(receipt, first);
        }
        let report = picker_report(crate::native::import_font_paths(
            &mut c,
            [Ok(path)].into_iter(),
        ))?;
        assert_eq!(
            report,
            json!({"fonts":[],"failures":[],"skippedDuplicates":1})
        );
        assert_eq!(fs::read_dir(font_dir(&c)?)?.count(), 1);
        let mut c = font_client(root.path())?;
        FONT_READS.with(|n| n.set(0));
        let list = fonts(&mut c, "fonts_list_custom", &json!({}))?;
        assert_eq!(list[0]["id"], id);
        assert!(list[0].get("duplicate").is_none());
        assert_eq!(
            fonts(&mut c, "fonts_list_custom", &json!({"preferredIds":[]}))?,
            list
        );
        FONT_READS.with(|n| assert_eq!(n.get(), 0));
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn historical_consolidation_waits_for_preferences_and_persists_aliases() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        let dir = font_dir(&c)?;
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        for id in [&a, &b] {
            fs::write(dir.join(format!("{id}_copy.ttf")), b"true12345678")?;
        }
        let before = fonts(&mut c, "fonts_list_custom", &json!({}))?;
        assert_eq!(before.as_array().unwrap().len(), 2);
        for bad in [json!(null), json!(["not-id"])] {
            assert!(fonts(&mut c, "fonts_list_custom", &json!({"preferredIds":bad})).is_err());
        }
        let list = fonts(&mut c, "fonts_list_custom", &json!({"preferredIds":[b,a]}))?;
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["id"], b);
        assert_eq!(list[0]["aliasIds"], json!([a]));
        assert_eq!(
            crate::commands::get(&c.personal, &format!("font-alias:{a}"), V::Null)?,
            b
        );
        for old in before.as_array().unwrap() {
            assert_eq!(
                c.host.handle(old["url"].as_str().unwrap()).is_ok(),
                old["id"] == b
            );
        }
        let mut reopened = font_client(root.path())?;
        let again = fonts(
            &mut reopened,
            "fonts_list_custom",
            &json!({"preferredIds":[]}),
        )?;
        assert_eq!(again[0]["aliasIds"], json!([a]));
        assert!(
            fonts(
                &mut reopened,
                "fonts_remove_custom_batch",
                &json!({"ids":[a]})
            )
            .is_err()
        );
        Ok(())
    }

    #[cfg(desktop)]
    fn pending_font_pair() -> Result<(tempfile::TempDir, Client, String, String)> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        // Hold cleanup at the transaction boundary, as with a locked file.
        c.sessions.fonts.cleanup.lock().unwrap().running = true;
        let dir = font_dir(&c)?;
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        for id in [&a, &b] {
            fs::write(dir.join(format!("{id}_copy.ttf")), b"true12345678")?;
        }
        fonts(&mut c, "fonts_list_custom", &json!({"preferredIds":[b]}))?;
        let pending = scan(&c, &dir)?.pending;
        assert_eq!(pending[&a].keeper.as_ref().unwrap().0, b);
        Ok((root, c, a, b))
    }

    #[cfg(desktop)]
    #[test]
    fn removing_pending_duplicates_keeper_allows_reimport_in_either_order() -> Result<()> {
        for keeper_first in [false, true] {
            let (root, mut c, a, b) = pending_font_pair()?;
            let dir = font_dir(&c)?;
            fonts(&mut c, "fonts_remove_custom", &json!({"id":b}))?;
            let pending = scan(&c, &dir)?.pending;
            assert!(pending[&a].keeper.is_none());
            let order = if keeper_first { [&b, &a] } else { [&a, &b] };
            for id in order {
                purge(&c.personal, id, &pending[id])?;
            }
            drop(c);

            let c = font_client(root.path())?;
            assert!(scan(&c, &dir)?.pending.is_empty());
            assert_eq!(fs::read_dir(&dir)?.count(), 0);
            let imported = copy_font(&c, "again.ttf", &b"true12345678"[..], None)?;
            assert_ne!(imported["id"], a);
            assert_ne!(imported["id"], b);
            assert_eq!(fs::read_dir(&dir)?.count(), 1);
        }
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn stranded_duplicate_requires_durable_removal_and_its_own_digest() -> Result<()> {
        let (root, mut c, a, b) = pending_font_pair()?;
        let dir = font_dir(&c)?;
        let old = scan(&c, &dir)?.pending.remove(&a).unwrap();
        c.personal.db.execute_batch(
            "CREATE TEMP TRIGGER fail_update BEFORE UPDATE ON client_settings
             WHEN OLD.key GLOB 'font-pending:a*' BEGIN SELECT RAISE(ABORT,'fail'); END",
        )?;
        assert!(fonts(&mut c, "fonts_remove_custom", &json!({"id":b})).is_err());
        assert!(scan(&c, &dir)?.entries.contains_key(&b));
        c.personal.db.execute_batch("DROP TRIGGER fail_update")?;
        fonts(&mut c, "fonts_remove_custom", &json!({"id":b}))?;
        purge(&c.personal, &b, &scan(&c, &dir)?.pending[&b])?;
        // Restore exactly the stale row written by the pre-fix transaction.
        crate::commands::set(&c.personal, &format!("font-pending:{a}"), &json!(old))?;
        drop(c);

        let c = font_client(root.path())?;
        let mut wrong = scan(&c, &dir)?.pending.remove(&a).unwrap();
        // Even a matching stamp and matching recorded digests cannot authorize
        // deletion when the bytes on disk differ from that digest.
        wrong.file.sha256 = digest(b"truechanged!");
        let (_, keeper) = wrong.keeper.as_mut().unwrap();
        keeper.sha256.clone_from(&wrong.file.sha256);
        assert!(purge(&c.personal, &a, &wrong).is_err());
        assert_eq!(fs::read(dir.join(&old.path))?, b"true12345678");
        copy_font(&c, "again.ttf", &b"true12345678"[..], None)?;
        assert!(scan(&c, &dir)?.pending.is_empty());
        assert!(!dir.join(&old.path).exists());
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn pending_duplicate_follows_consolidation_and_repairs_legacy_retirement() -> Result<()> {
        let (root, mut c, a, b) = pending_font_pair()?;
        let dir = font_dir(&c)?;
        let next = "c".repeat(32);
        let bytes = b"true12345678";
        let old = scan(&c, &dir)?.pending.remove(&a).unwrap();
        let survivor = dir.join(format!("{next}_copy.ttf"));
        fs::write(&survivor, bytes)?;
        fonts(&mut c, "fonts_list_custom", &json!({"preferredIds":[next]}))?;
        let pending = scan(&c, &dir)?.pending;
        assert_eq!(pending[&a].keeper.as_ref().unwrap().0, next);
        purge(&c.personal, &b, &pending[&b])?;

        // A pre-fix row still points to B. A missing live winner is not proof of removal.
        let hidden = root.path().join("hidden.ttf");
        fs::rename(&survivor, &hidden)?;
        assert!(purge(&c.personal, &a, &old).is_err());
        fs::rename(&hidden, &survivor)?;
        verify_keeper(&c.personal, &dir, &a, &old)?;
        fonts(&mut c, "fonts_remove_custom", &json!({"id":next}))?;
        let pending = scan(&c, &dir)?.pending;
        purge(&c.personal, &next, &pending[&next])?;
        crate::commands::set(&c.personal, &format!("font-pending:{a}"), &json!(old))?;
        drop(c);

        let c = font_client(root.path())?;
        copy_font(&c, "again.ttf", &bytes[..], None)?;
        assert!(scan(&c, &dir)?.pending.is_empty());
        assert_eq!(fs::read_dir(&dir)?.count(), 1);
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn atomic_removal_rolls_back_before_revocation_and_rejects_replacements() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        let dir = font_dir(&c)?;
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        for id in [&a, &b] {
            fs::write(dir.join(format!("{id}_copy.ttf")), format!("true{id}"))?;
        }
        let before = fonts(&mut c, "fonts_list_custom", &json!({}))?;
        let batch = "fonts_remove_custom_batch";
        for bad in [
            json!([]),
            json!([a, a]),
            json!([a, "c".repeat(32)]),
            json!([a, "../invalid"]),
        ] {
            assert!(fonts(&mut c, batch, &json!({"ids":bad})).is_err());
        }
        let args = json!({"ids":[b,a]});
        c.personal.db.execute_batch(
            "CREATE TEMP TRIGGER fail_retire BEFORE INSERT ON client_settings
            WHEN NEW.key GLOB 'font-pending:a*' BEGIN SELECT RAISE(ABORT,'fail'); END",
        )?;
        assert!(fonts(&mut c, batch, &args).is_err());
        assert_eq!(fs::read_dir(&dir)?.count(), 2);
        assert_eq!(fonts(&mut c, "fonts_list_custom", &json!({}))?, before);
        c.personal.db.execute_batch("DROP TRIGGER fail_retire")?;
        // Pause scheduling to model process exit immediately after commit.
        c.sessions.fonts.cleanup.lock().unwrap().running = true;
        assert_eq!(
            fonts(&mut c, batch, &args)?,
            json!({"removedIds":[b,a],"pendingCleanup":2})
        );
        for item in before.as_array().unwrap() {
            assert!(c.host.handle(item["url"].as_str().unwrap()).is_err());
        }
        let replaced = dir.join(format!("{b}_copy.ttf"));
        fs::write(&replaced, b"truechanged!")?;
        assert!(!cleanup_pass(&c.personal.dir)?);
        assert_eq!(fs::read(replaced)?, b"truechanged!");
        assert!(!dir.join(format!("{a}_copy.ttf")).exists());
        assert_eq!(fonts(&mut c, "fonts_list_custom", &json!({}))?, json!([]));
        Ok(())
    }

    #[cfg(desktop)]
    #[test]
    fn simultaneous_imports_publish_one_session() -> Result<()> {
        let root = tempfile::tempdir()?;
        let c = font_client(root.path())?;
        let barrier = std::sync::Barrier::new(2);
        let mut one = c.worker(false)?;
        let mut two = c.worker(false)?;
        let run = |client: &mut Client| {
            barrier.wait();
            fonts(
                client,
                "fonts_import_custom",
                &json!({"filename":"one.ttf","base64Font":STANDARD.encode(b"true12345678")}),
            )
        };
        std::thread::scope(|s| -> Result<()> {
            let other = s.spawn(|| run(&mut one));
            let b = run(&mut two)?;
            let a = other.join().unwrap()?;
            assert_ne!(a["duplicate"], b["duplicate"]);
            assert_eq!(a["url"], b["url"]);
            assert_eq!(c.host.session_count(), 1);
            assert_eq!(fs::read_dir(font_dir(&c)?)?.count(), 1);
            Ok(())
        })
    }

    #[cfg(desktop)]
    #[test]
    fn failed_font_chunks_cannot_publish_partial_files() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = font_client(root.path())?;
        let dir = font_dir(&c)?;
        let mut chunk = json!({"transferId":Uuid::new_v4().to_string(), "filename":"a.otf",
            "offset":0, "total":12, "base64":STANDARD.encode(b"OTTO")});
        assert!(fonts_import_chunk(&mut c, &chunk)?.is_null());
        assert!(fonts_import_chunk(&mut c, &chunk).is_err());
        assert_eq!(fs::read_dir(&dir)?.count(), 1);
        chunk["offset"] = json!(5);
        assert!(fonts_import_chunk(&mut c, &chunk).is_err());
        assert_eq!(fs::read_dir(&dir)?.count(), 0);
        chunk["offset"] = json!(0);
        chunk["total"] = json!(MAX_FONT_BYTES + 1);
        assert!(fonts_import_chunk(&mut c, &chunk).is_err());
        chunk["total"] = json!(12);
        chunk["base64"] = json!(STANDARD.encode(b"ttcf12345678"));
        assert!(fonts_import_chunk(&mut c, &chunk).is_err());
        assert_eq!(fs::read_dir(&dir)?.count(), 0);
        fs::write(
            dir.join(format!("{}_bad.otf", Uuid::new_v4().simple())),
            b"ttcf12345678",
        )?;
        assert_eq!(fonts(&mut c, "fonts_list_custom", &json!({}))?, json!([]));
        Ok(())
    }

    #[test]
    fn png_header_length_and_basename() -> Result<()> {
        let valid = STANDARD.encode(b"\x89PNG\r\n\x1a\n");
        assert_eq!(png("../a\\b:?.png", &valid)?.0, "b.png");
        assert!(png("a.png", "YmFk").is_err());
        assert!(decode("YWJj", 2).is_err());
        Ok(())
    }
    #[test]
    fn drop_imports_into_sqlite_in_chunks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(dir.path(), "device")?;
        let transfer = Uuid::new_v4();
        let stage = p.dir.join(format!("drop-{}", transfer.simple()));
        let mut file = json!({"filename":"../book.txt","total":6,"offset":0,"transferId":transfer.to_string(),"base64":"YWJj"});
        assert!(import_files(&mut p, &json!([file]))?.ids.is_empty());
        assert!(stage.join("book.txt").is_file());
        assert!(import_files(&mut p, &json!([file])).is_err());
        assert!(stage.join("book.txt").is_file());
        file["offset"] = json!(3);
        file["base64"] = json!("ZGVm");
        let ids = import_files(&mut p, &json!([file]))?.ids;
        assert!(!stage.exists());
        assert_eq!(p.books()?[0].id, ids[0]);
        assert_eq!(p.search(Some(&ids[0]), "abcdef")?.len(), 1);
        assert_eq!(p.pending_fts_count()?, 1);
        p.drain_pending_fts_chunk(100)?;
        assert_eq!(p.pending_fts_count()?, 0);
        assert_eq!(p.search(None, "abcdef")?.len(), 1);
        Ok(())
    }

    #[test]
    fn bad_chunks_and_mixed_imports_leave_no_staging_copies() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(root.path(), "device")?;
        let transfer = Uuid::new_v4();
        let mut file = json!({"filename":"bad.epub","total":6,"offset":0,"transferId":transfer.to_string(),"base64":"YWJj"});
        assert!(import_files(&mut p, &json!([file]))?.ids.is_empty());
        file["offset"] = json!(3);
        file["base64"] = json!("!");
        assert!(import_files(&mut p, &json!([file])).is_err());
        assert!(!p.dir.join(format!("drop-{}", transfer.simple())).exists());
        let mixed = json!([
            {"filename":"bad.epub","base64":"YmFkAGJpbg=="},
            {"filename":"book.txt","base64":"YWJjZGVm"}
        ]);
        let batch = import_files(&mut p, &mixed)?;
        assert_eq!(batch.ids.len(), 1);
        assert_eq!(batch.failures.len(), 1);
        assert_eq!(batch.failures[0]["name"], "bad.epub");
        assert_eq!(p.books()?.len(), 1);
        for entry in fs::read_dir(&p.dir)? {
            assert!(!entry?.file_name().to_string_lossy().starts_with("drop-"));
        }
        Ok(())
    }

    #[test]
    fn abandoned_drop_cleanup_skips_live_and_unrelated_entries() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = ps_db::Partition::open(root.path(), "device")?;
        let transfer = Uuid::new_v4();
        let file = json!({"filename":"book.txt","total":6,"offset":0,"transferId":transfer.to_string(),"base64":"YWJj"});
        assert!(import_files(&mut p, &json!([file]))?.ids.is_empty());
        let stage = p.dir.join(format!("drop-{}", transfer.simple()));
        let path = stage.join("book.txt");
        prune_abandoned_drops(&p.dir);
        assert!(path.exists());
        let old = std::time::SystemTime::now() - DROP_TTL - Duration::from_secs(60);
        File::options().write(true).open(&path)?.set_modified(old)?;
        let unrelated = p.dir.join("drop-not-a-transfer");
        fs::create_dir(&unrelated)?;
        File::create(unrelated.join("keep.txt"))?.set_modified(old)?;
        let nested = p.dir.join(format!("drop-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(nested.join("keep"))?;
        prune_abandoned_drops(&p.dir);
        assert!(!stage.exists());
        assert!(unrelated.join("keep.txt").exists());
        assert!(nested.join("keep").is_dir());
        Ok(())
    }
}
