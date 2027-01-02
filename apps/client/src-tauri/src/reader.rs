use crate::commands::*;
use crate::reading_sync;
use crate::remote::lock_readable;
use anyhow::{Context, Result, ensure};
use ps_db::Partition;
use ps_reader_host::{Loader, Resource, image_index, sanitize_images};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque, hash_map::Entry},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
#[cfg(target_os = "android")]
use tauri::AppHandle;
pub(crate) mod illustrations;
static UPGRADE_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

pub(crate) fn register_upgrade_emitter(app: &tauri::AppHandle) {
    UPGRADE_APP.get_or_init(|| app.clone());
}
mod positions;
#[allow(unused_imports)]
pub(crate) use illustrations::{list_book_images, upgrade_epub};
mod stats;
pub(crate) use stats::stats_archive;
#[path = "reader/semantics/full_body.rs"]
mod full_body;
mod publisher;
mod semantics;
mod window;

pub fn confined(dir: &Path, rel: &str) -> Result<PathBuf> {
    let file = dir.join(rel).canonicalize()?;
    ensure!(file.starts_with(dir) && file.is_file());
    Ok(file)
}
pub(crate) fn url(token: &str, key: &str) -> String {
    let prefix = if cfg!(any(windows, target_os = "android")) {
        "http://psreader.localhost"
    } else {
        "psreader://localhost"
    };
    format!("{prefix}/v3/{token}/{key}")
}
pub(crate) mod storage;
mod zip_cache;

fn account_image(p: &Partition, path: &str) -> Result<Loader> {
    let file = confined(&p.dir, path)?;
    ensure!(file.starts_with(p.dir.join("reading")));
    Ok(Box::new(move || {
        let mut bytes = Vec::new();
        File::open(&file)?
            .take((32 << 20) + 1)
            .read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 32 << 20);
        checked_image(bytes)
    }))
}

fn checked_image(bytes: Vec<u8>) -> Result<Resource> {
    ensure!(bytes.len() <= 32 << 20, "image too large");
    let mime = ps_reader_host::image_mime(&bytes)?;
    Ok(Resource {
        bytes,
        mime: mime.into(),
    })
}

pub(crate) fn open_archive(
    #[cfg(target_os = "android")] _app: &AppHandle,
    dir: &Path,
    uri: &str,
    copy: bool,
) -> Result<File> {
    #[cfg(target_os = "android")]
    if uri.starts_with("content://") {
        return crate::native::descriptor(_app, uri, "r");
    }
    let path = if copy {
        confined(dir, uri)?
    } else {
        PathBuf::from(uri)
    };
    Ok(File::open(path)?)
}

// Older importers used the first 24 characters and an ellipsis as a title.
// Keep explicit headings, even when the author ended one with an ellipsis.
fn opening_title(title: &str, source: &str) -> bool {
    if source == "opening" {
        return true;
    }
    if matches!(
        source,
        "heading" | "toc" | "nav" | "ncx" | "document_title" | "filename"
    ) {
        return false;
    }
    let title = title.trim();
    let length = title.chars().count();
    length >= 12 && title.ends_with(['…', '⋯'])
        || length >= 15 && title.ends_with("...")
        || length >= 20 && title.contains(['。', '！', '？', '；', '\n'])
}

fn navigation_metadata(title: &str, index: usize, raw: Option<String>, lines: &[String]) -> V {
    // A partially migrated row can disagree with navigationTitle. read_title
    // then labels it legacy, but its original opening source still disqualifies it.
    let was_opening = raw
        .as_deref()
        .filter(|s| s.contains("opening"))
        .and_then(|s| serde_json::from_str::<V>(s).ok())
        .is_some_and(|meta| meta["source"] == "opening");
    let mut meta = ps_db::read_title(title, index, raw, lines);
    if meta["source"] == "page_role" {
        // Physical ChapterTitleSource has no page_role variant. Preserve the
        // stored label without suggesting a heading. Logical nodes keep the role.
        meta["source"] = json!("legacy");
    }
    if meta["source"] == "generated" && title == format!("第 {} 章", index.saturating_add(1)) {
        meta["navigationTitle"] = json!(ps_db::safe_chapter_title("", index));
    }
    if !was_opening && !opening_title(title, meta["source"].as_str().unwrap_or_default()) {
        return meta;
    }
    let mut safe = ps_db::title_metadata("", index, "generated");
    for field in ["headingLevel", "depth"] {
        if let Some(value) = meta.get(field) {
            safe[field] = value.clone();
        }
    }
    safe
}

// The directory and loaded body must expose the same header, including after eviction.
fn chapter_header(row: &rusqlite::Row<'_>, lines: &[String]) -> Result<V> {
    let index = row.get::<_, usize>(0)?;
    let meta = navigation_metadata(
        row.get_ref(2)?.as_str()?,
        index,
        row.get("title_meta_json")?,
        lines,
    );
    let mut header = json!({
        "index":index, "key":row.get_ref(1)?.as_str()?,
        "title":meta["navigationTitle"], "contentVersion":row.get::<_,u64>("content_version")?
    });
    for field in ["headingLevel", "depth"] {
        if let Some(value) = meta.get(field) {
            header[field] = value.clone();
        }
    }
    header["titleMetadata"] = meta;
    Ok(header)
}

// The IPC consumer owns the HTML. Do not mirror the whole book into a second
// ReaderHost session: only the lazily loaded image URLs reference that host.
pub fn chapter_dto(row: &rusqlite::Row<'_>, html: String, lines: Vec<String>) -> Result<V> {
    let mut dto = chapter_header(row, &lines)?;
    dto["wordCount"] = json!(lines.iter().map(|s| s.chars().count()).sum::<usize>());
    dto["html"] = V::String(html);
    dto["paragraphs"] = V::Array(paragraphs(lines));
    Ok(dto)
}
pub fn paragraphs(lines: Vec<String>) -> Vec<V> {
    lines
        .into_iter()
        .enumerate()
        .map(|(i, line)| {
            let mut para =
                json!({"index":i,"id":format!("p{i}"),"hasHeimu":line.contains("[黑幕]")});
            para["text"] = V::String(line);
            para
        })
        .collect()
}

fn matches_label(value: &str, start: usize, end: usize, label: &str) -> bool {
    // Compare code units directly, without allocating the entire paragraph per note.
    start < end
        && label.encode_utf16().count() == end - start
        && value
            .encode_utf16()
            .skip(start)
            .take(end - start)
            .eq(label.encode_utf16())
}

fn attach_epub_notes(
    p: &Partition,
    book: &str,
    chapter: Option<u64>,
    chapters: &mut [V],
) -> Result<()> {
    // Use the same ordered chapter window as the spine query, including single
    // chapter loads. Books without mappings keep the original paragraph DTO.
    let mut statement = p.db.prepare_cached(
        "SELECT n.chapter_index,n.paragraph_index,n.ordinal,n.label,n.body_text,n.start_utf16,n.end_utf16,
                coalesce(n.kind,'footnote'),n.target_chapter,n.target_paragraph,coalesce(n.unanchored,0),
                coalesce(t.stable_chapter_key,t.href)
         FROM epub_notes n JOIN spine_items s ON s.id=n.spine_id AND s.book_id=n.book_id
              AND s.ordinal=n.chapter_index
         LEFT JOIN spine_items t ON t.book_id=n.book_id AND t.ordinal=n.target_chapter
         WHERE n.book_id=?1 AND n.chapter_index BETWEEN
         coalesce(?2,0) AND coalesce(?2,9223372036854775807)
         ORDER BY n.chapter_index,n.paragraph_index,n.ordinal",
    )?;
    let mut rows = statement.query(params![book, chapter])?;
    let mut chapters = chapters.iter_mut().peekable();
    while let Some(row) = rows.next()? {
        let index = row.get::<_, u64>(0)?;
        while chapters
            .peek()
            .is_some_and(|ch| ch["index"].as_u64() < Some(index))
        {
            chapters.next();
        }
        let paragraph = row.get::<_, usize>(1)?;
        let Some(ch) = chapters.peek_mut().filter(|ch| ch["index"] == index) else {
            continue;
        };
        let generation = ch["semanticGeneration"].as_u64().unwrap_or_default();
        let Some(para) = ch["paragraphs"].get_mut(paragraph) else {
            continue;
        };
        let ordinal = row.get::<_, usize>(2)?;
        let label = row.get::<_, String>(3)?;
        let start = row.get::<_, usize>(5)?;
        let end = row.get::<_, usize>(6)?;
        let Some(line) = para["text"].as_str() else {
            continue;
        };
        // A stale row must never attach to a new image-repaired paragraph. The
        // label and both UTF-16 boundaries have to describe the current text.
        let unanchored = row.get::<_, bool>(10)?;
        if !unanchored && !matches_label(line, start, end, &label) {
            continue;
        }
        let mixed = para["inlineRefs"]
            .as_array()
            .is_some_and(|refs| !refs.is_empty());
        // Only a resolved annotation at this exact UTF-16 span supersedes an
        // old note. A repeated number, navigation link or broken ref does not.
        if !unanchored
            && para["inlineRefs"].as_array().is_some_and(|refs| {
                refs.iter().any(|r| {
                    r["channel"] == "annotation"
                        && r["previewKind"] != "unavailable"
                        && r.get("missingReason").is_none()
                        && r["definitionId"].is_string()
                        && r["anchor"]["type"] == "text"
                        && r["anchor"]["startUtf16"] == start
                        && r["anchor"]["endUtf16"] == end
                })
            })
        {
            continue;
        }
        let id = format!("epub-{index}-{paragraph}-{ordinal}");
        let body: String = row.get(4)?;
        let hidden = body.contains("[黑幕]");
        let body = if hidden { "[黑幕]".to_owned() } else { body };
        let clipped = body.len() >= 16_384 && body.chars().count() == 16_384;
        let mut note = json!({
            "id": id,
            "label": label,
            "body": body,
            "kind": row.get::<_,String>(7)?,
            "targetChapterIndex":row.get::<_,Option<usize>>(8)?,
            "targetParagraphIndex":row.get::<_,Option<usize>>(9)?,
        });
        if !unanchored {
            note["startUtf16"] = json!(start);
            note["endUtf16"] = json!(end);
        }
        if clipped {
            note["truncated"] = json!(true);
        }
        // ReaderCanvas prefers inlineRefs for the entire paragraph. Mirror
        // surviving old markers there without changing pure legacy paragraphs.
        if mixed {
            let anchor = if unanchored {
                json!({"type":"point","label":label,"offsetUtf16":line.encode_utf16().count()})
            } else {
                json!({"type":"text","label":label,"startUtf16":start,"endUtf16":end})
            };
            let mut reference = json!({"id":id,"generation":generation,"channel":"annotation","kind":note["kind"],
                "definitionId":id,"anchor":anchor,"hasHeimu":hidden || para["hasHeimu"] == true});
            if let Some(key) = row.get::<_, Option<String>>(11)?
                && let Some(target) = note["targetParagraphIndex"].as_u64()
            {
                reference["target"] = json!({"type":"text","chapterKey":key,
                    "chapterIndex":note["targetChapterIndex"],"paragraphIndex":target,"startUtf16":0});
            }
            para["inlineRefs"]
                .as_array_mut()
                .context("inline references")?
                .push(reference);
        }
        if para["footnotes"].is_null() {
            para["footnotes"] = V::Array(Vec::new());
        }
        para["footnotes"]
            .as_array_mut()
            .context("footnotes")?
            .push(note);
        if mixed {
            ch["annotationBodies"][&id] =
                json!({"id":id,"body":body,"hasHeimu":hidden,"truncated":clipped});
        }
    }
    Ok(())
}

pub fn plain(html: &str) -> Vec<String> {
    let fragment = scraper::Html::parse_fragment(html);
    // Match the outermost prose blocks used to number Web annotation anchors.
    // A paragraph inside a list item or quotation must not advance the index twice.
    let blocks = scraper::Selector::parse("p,blockquote,li,h2,h3,h5,pre").unwrap();
    let mut lines = fragment
        .select(&blocks)
        .filter(|element| {
            !element
                .ancestors()
                .filter_map(scraper::ElementRef::wrap)
                .any(|ancestor| blocks.matches(&ancestor))
        })
        .map(|e| e.text().collect())
        .collect::<Vec<String>>();
    if lines.iter().all(|line| line.trim().is_empty()) {
        lines.clear();
        lines.push(fragment.root_element().text().collect())
    }
    lines
}

#[test]
fn prose_indices_keep_h5_and_count_nested_blocks_once() {
    let html = "<h5>标题</h5><blockquote><p>甲</p><p>乙</p></blockquote>\
                <ul><li><p>丙𠮷</p></li></ul><pre> 丁 </pre><p>尾</p>";
    assert_eq!(plain(html), ["标题", "甲乙", "丙𠮷", " 丁 ", "尾"]);
    assert_eq!(text_lines("[]", html), plain(html));
    assert_eq!(text_lines(r#"["已存"]"#, html), ["已存"]);
}

/// Look up settings and the winning local cover in a single statement. Bind
/// only the ids that survived the shelf query, including single-book edits.
fn shelf_details(p: &Partition, books: &[ps_db::ShelfBook]) -> Result<HashMap<String, V>> {
    let requested: Vec<_> = books
        .iter()
        .map(|b| {
            (
                &b.id,
                b.cover_url
                    .as_deref()
                    .and_then(|v| v.strip_prefix("cover:")),
            )
        })
        .collect();
    let mut query = p.db.prepare_cached(
        "WITH requested(id, asset) AS (
             SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?1)
         )
         SELECT r.id,h.value,m.value,f.value,c.value,
         CASE WHEN r.asset IS NOT NULL THEN coalesce(
           (SELECT relative_path FROM cover_variants WHERE book_id=r.id ORDER BY width DESC LIMIT 1),
           (SELECT relative_path FROM assets WHERE book_id=r.id AND id=r.asset AND kind='cover' AND state='ready'))
         END
         FROM requested r
         LEFT JOIN client_settings h ON h.key='hide:'||r.id
         LEFT JOIN client_settings m ON m.key='memo:'||r.id
         LEFT JOIN client_settings f ON f.key='finished:'||r.id
         LEFT JOIN client_settings c ON c.key='cover:'||r.id")?;
    let mut rows = query.query([serde_json::to_string(&requested)?])?;
    let mut details = HashMap::with_capacity(books.len());
    while let Some(row) = rows.next()? {
        let setting = |i: usize, default: V| -> Result<V> {
            Ok(match row.get::<_, Option<String>>(i)? {
                Some(raw) => serde_json::from_str(&raw)?,
                None => default,
            })
        };
        details.insert(
            row.get(0)?,
            json!({
                "hide":setting(1,json!(false))?, "memo":setting(2,json!(""))?,
                "finished":setting(3,V::Null)?, "cover":setting(4,V::Null)?,
                "file":row.get::<_,Option<String>>(5)?,
            }),
        );
    }
    Ok(details)
}

fn text_lines(stored: &str, sanitized_html: &str) -> Vec<String> {
    let lines = serde_json::from_str::<Vec<String>>(stored).unwrap_or_default();
    if !sanitized_html.is_empty() && lines.iter().all(|line| line.trim().is_empty()) {
        return plain(sanitized_html);
    }
    lines
}

struct PendingSessions {
    host: Arc<ps_reader_host::ReaderHost>,
    tokens: HashMap<String, String>,
}
impl Drop for PendingSessions {
    fn drop(&mut self) {
        if !self.tokens.is_empty() {
            self.host
                .close_many(self.tokens.values().map(String::as_str));
        }
    }
}

// A repair scans the entire source, including for a single chapter request.
// Negative results are valid only for this particular device binding.
#[derive(PartialEq)]
struct RepairKey {
    dir: PathBuf,
    book: String,
    uri: String,
    copy: bool,
    fingerprint: String,
    modified: Option<i64>,
    permission: Option<String>,
}
static REPAIRS: Mutex<VecDeque<RepairKey>> = Mutex::new(VecDeque::new());

pub(super) fn reset_repair(p: &Partition, book: &str) {
    REPAIRS
        .lock()
        .unwrap()
        .retain(|key| key.dir != p.dir || key.book != book);
}

fn repair_candidate(
    p: &Partition,
    book: &str,
    chapter: Option<u64>,
) -> Result<Option<(String, bool)>> {
    let binding =
        p.db.prepare_cached(
            "SELECT f.uri,b.storage_mode='copy',f.fingerprint,f.modified_ns,f.permission_ref
         FROM file_bindings f JOIN local_books b ON b.id=f.book_id
         WHERE f.book_id=? AND f.status='ready'",
        )?
        .query_row([book], |row| {
            Ok(RepairKey {
                dir: p.dir.clone(),
                book: book.to_owned(),
                uri: row.get(0)?,
                copy: row.get(1)?,
                fingerprint: row.get(2)?,
                modified: row.get(3)?,
                permission: row.get(4)?,
            })
        })
        .optional()?;
    let Some(key) = binding else { return Ok(None) };
    if REPAIRS.lock().unwrap().contains(&key) {
        return Ok(None);
    }
    let needed: bool =
        p.db.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM spine_items WHERE book_id=?1
         AND ordinal BETWEEN coalesce(?2,0) AND coalesce(?2,9223372036854775807)
         AND instr(coalesce(html,ps_inflate(html_blob)),'<img')>0 AND instr(coalesce(html,ps_inflate(html_blob)),'psimg:')=0)",
        )?
        .query_row(params![book, chapter], |row| row.get(0))?;
    if !needed {
        return Ok(None);
    }
    let mut attempts = REPAIRS.lock().unwrap();
    if attempts.contains(&key) {
        return Ok(None);
    }
    if attempts.len() >= 256 {
        attempts.pop_front();
    }
    let source = (key.uri.clone(), key.copy);
    attempts.push_back(key);
    Ok(Some(source))
}

impl Client {
    pub fn close_book(&mut self, book: &str) {
        self.release_book_windows(book);
        for k in [
            format!("cover:{book}"),
            format!("chapters:{book}"),
            format!("pages:{book}"),
            format!("gallery:{book}"),
        ] {
            if let Some(t) = self.sessions.remove(&k) {
                self.host.close(&t)
            }
        }
    }
    pub fn shelf(&mut self, only: Option<&[String]>) -> Result<V> {
        let mut out = Vec::new();
        let mut pending = PendingSessions {
            host: self.host.clone(),
            tokens: HashMap::new(),
        };
        for p in self.parts() {
            let books = p.books_filtered(only)?;
            if books.is_empty() {
                continue;
            }
            let mut details = shelf_details(p, &books)?;
            for b in books {
                if self.denied(p, &b.id)? {
                    continue;
                }
                let mut value = json!(b);
                // Bind offline exports to the mounted partition, even after token expiry.
                if let Some(scope) = p.scope.strip_prefix("acct:") {
                    value["coReadingScope"] = json!(scope);
                }
                let key = &b.id;
                let mut detail = details.remove(key).context("book details")?;
                value["hideAnnotations"] = detail["hide"].take();
                value["bookMemo"] = detail["memo"].take();
                if detail["finished"] == true {
                    value["isFinished"] = json!(true);
                    value["progressPercent"] = json!(100);
                }
                if value["isFinished"] != true {
                    value["completedAt"] = V::Null;
                }
                value["coverUrl"] = detail["cover"].take();
                if value["coverUrl"].is_null()
                    && let Some(path) = detail["file"].as_str()
                {
                    let slot = format!("cover:{key}");
                    if let Some(t) = self
                        .sessions
                        .get(&slot)
                        .or_else(|| pending.tokens.get(&slot))
                        .filter(|t| self.host.has_session(t))
                    {
                        value["coverUrl"] = json!(url(t, "cover"))
                    } else if let Ok(file) = confined(&p.dir, path)
                        && (file.starts_with(p.dir.join("covers"))
                            || file.starts_with(p.dir.join("reading")))
                    {
                        let load: Loader = Box::new(move || {
                            let mut bytes = Vec::new();
                            File::open(&file)?
                                .take((8 << 20) + 1)
                                .read_to_end(&mut bytes)?;
                            ensure!(bytes.len() <= 8 << 20);
                            checked_image(bytes)
                        });
                        let token = self.host.open_pages(
                            b.co_reading_book_id.as_deref().unwrap_or(key),
                            HashMap::from([("cover".into(), load)]),
                        )?;
                        let token = pending.tokens.entry(slot).or_insert(token);
                        value["coverUrl"] = json!(url(token, "cover"));
                    }
                }
                out.push(value)
            }
        }
        self.sessions.extend(pending.tokens.drain());
        Ok(V::Array(out))
    }
    fn load_spine(
        &self,
        book: &str,
        #[cfg(target_os = "android")] app: &AppHandle,
        chapter_index: Option<u64>,
        report: Option<publisher::Status>,
        opening: bool,
    ) -> Result<(V, Option<String>)> {
        let p = self.part(book)?;
        // The window owner already prefetches neighbours. Reuse query plans across
        // those loads without retaining chapter text or bypassing access checks.
        let snapshot = p.db.unchecked_transaction()?;
        let (reference, format, version, generation): (String, String, i64, u64) =
            p.db.prepare_cached(
                "SELECT coalesce(remote_ref,id),format,semantic_version,semantic_generation FROM local_books
                 WHERE id=? AND availability='ready'",
            )?
            .query_row([book], |r| Ok((r.get(0)?, r.get(1)?,r.get(2)?,r.get(3)?)))?;
        let mut out = Vec::new();
        // Read slots, text and notes from the same WAL snapshot during upgrades.
        let local_epub = p.scope == "device" && matches!(format.as_str(), "EPUB" | "FIXED_EPUB");
        let mut check_upgrade = opening
            || version < ps_importer::EPUB_SEMANTIC_VERSION
            || generation == 0
            || (local_epub && !window::catalog_ready(&snapshot, book)?);
        let mut pages: HashMap<String, Loader> = HashMap::new();
        let mut source = None;
        let mut mobi_binding = None;
        let mut archive_image = |name: String| -> Result<Loader> {
            if matches!(format.as_str(), "MOBI" | "AZW3") {
                if mobi_binding.is_none() {
                    mobi_binding = Some(p.db.query_row(
                        "SELECT f.uri,b.storage_mode='copy' FROM file_bindings f
                         JOIN local_books b ON f.book_id=b.id
                         WHERE f.book_id=? AND f.status='ready'",
                        [book],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?)),
                    )?);
                }
                let (uri, copy) = mobi_binding.clone().expect("bound MOBI");
                let dir = p.dir.clone();
                #[cfg(target_os = "android")]
                let app = app.clone();
                return Ok(Box::new(move || {
                    let mut file = open_archive(
                        #[cfg(target_os = "android")]
                        &app,
                        &dir,
                        &uri,
                        copy,
                    )?;
                    checked_image(ps_importer::read_mobi_image(&mut file, &name)?)
                }));
            }
            if source.is_none() {
                source = Some(zip_cache::Archive::for_book(
                    p,
                    book,
                    #[cfg(target_os = "android")]
                    app,
                )?);
            }
            Ok(source.as_ref().expect("bound archive").loader(name))
        };
        let mut st = p.db.prepare_cached(
            "SELECT ordinal,coalesce(stable_chapter_key,href),coalesce(title,''),
                    coalesce(html,ps_inflate(html_blob),''),coalesce(paragraphs_json,ps_inflate(paragraphs_blob),'[]'),kind,href,id,
                    (SELECT relative_path FROM assets a WHERE a.id=spine_items.asset_id
                      AND a.book_id=spine_items.book_id AND a.kind='illustration' AND a.state='ready'),width,height,content_version,title_meta_json
             FROM spine_items WHERE book_id=?1
             AND ordinal BETWEEN coalesce(?2,0) AND coalesce(?2,9223372036854775807)
             ORDER BY ordinal",
        )?;
        let mut rows = st.query(params![book, chapter_index])?;
        while let Some(row) = rows.next()? {
            let index = row.get::<_, usize>(0)?;
            let raw = row.get_ref(3)?.as_str()?;
            check_upgrade |= row.get::<_, i64>(11)? < ps_importer::EPUB_CONTENT_VERSION
                || matches!(row.get_ref(12)?, rusqlite::types::ValueRef::Null)
                || raw.contains("<img") && !raw.contains("psimg:");
            let mut html = if raw.is_empty() {
                String::new()
            } else {
                sanitize_images(raw, |s| image_index(s).map(|i| format!("psimg:{i}")))
            };
            let mut assets = BTreeSet::new();
            let spine = row.get_ref(7)?.as_str()?;
            let comic = row.get_ref(5)?.as_str()? == "comic_page";
            if comic {
                let loader = if p.scope == "device" {
                    archive_image(row.get(6)?)?
                } else {
                    html.clear();
                    account_image(p, row.get_ref(8)?.as_str()?)?
                };
                pages.insert(format!("item{index}"), loader);
            } else if p.scope == "device" {
                let mut archive =
                    p.db.prepare_cached("SELECT ordinal,href FROM spine_images WHERE spine_id=?")?;
                for item in archive.query_map([spine], |r| {
                    Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?))
                })? {
                    let (n, name) = item?;
                    match archive_image(name) {
                        Ok(loader) => {
                            assets.insert(n);
                            pages.insert(format!("image{index}_{n}"), loader);
                        }
                        // Keep stored image slots in paragraphs_json so cached
                        // text remains readable when the original is offline.
                        Err(_) if matches!(format.as_str(), "EPUB" | "FIXED_EPUB") => {
                            continue;
                        }
                        Err(error) => return Err(error),
                    }
                }
            } else {
                // Co-reading spine_images hold psimg: ordinals for slot projection.
                // Only ready account assets supply the image bytes.
                let mut images = p.db.prepare_cached(
                    "SELECT relative_path,CAST(origin AS INTEGER) FROM assets
                     WHERE book_id=? AND canonical_chapter_slug=?
                     AND kind='illustration' AND state='ready' ORDER BY origin",
                )?;
                for asset in images.query_map(params![book, spine], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, usize>(1)?))
                })? {
                    let (path, n) = asset?;
                    assets.insert(n);
                    pages.insert(format!("image{index}_{n}"), account_image(p, &path)?);
                }
            }
            let stored = row.get_ref(4)?.as_str()?;
            let slots = illustrations::slots(p, spine)?;
            if html.is_empty() && matches!(format.as_str(), "TXT" | "MD") {
                for line in serde_json::from_str::<Vec<String>>(stored)? {
                    html.push_str("<p>");
                    html.push_str(
                        &line
                            .replace('&', "&amp;")
                            .replace('<', "&lt;")
                            .replace('>', "&gt;"),
                    );
                    html.push_str("</p>");
                }
            }
            let mut images = Vec::new();
            if !comic && assets.is_empty() && html.contains("psimg:") {
                // Text-first co-reading commits may expose a chapter before its
                // media queue finishes. Remove unresolved image sources so the
                // reader keeps the chapter text and never opens a dead loader.
                html = ps_reader_host::sanitize_images(&html, |_| None);
            }
            let mut lines = if !slots.is_empty() {
                serde_json::from_str(stored)?
            } else if assets.is_empty() {
                text_lines(stored, &html)
            } else {
                // Older co-reading caches retained img tags without src.
                if !html.contains("psimg:") {
                    let mut iter = assets.iter();
                    let mut pieces = html.split("<img");
                    let mut anchored = pieces.next().unwrap_or_default().to_owned();
                    for piece in pieces {
                        anchored.push_str("<img");
                        if let Some(n) = iter.next() {
                            anchored.push_str(&format!(r#" src="psimg:{n}""#));
                        }
                        anchored.push_str(piece);
                    }
                    html = anchored;
                }
                let mut lines = Vec::new();
                for (line, image) in ps_reader_host::illustrated_lines(&html) {
                    if let Some(n) = image.filter(|n| assets.contains(n)) {
                        images.push((lines.len(), n));
                    }
                    lines.push(line);
                }
                if lines.is_empty() {
                    lines = text_lines(stored, &html);
                }
                // Legacy rows may have ready illustrations but no surviving img tags.
                if images.is_empty() {
                    for n in assets {
                        images.push((lines.len(), n));
                        lines.push(String::new());
                    }
                }
                lines
            };
            if comic && lines.is_empty() {
                lines.push(String::new());
            }
            let mut chapter = chapter_dto(row, html, lines)?;
            illustrations::attach(&mut chapter, &mut pages, index, slots)?;
            if comic {
                chapter["paragraphs"][0]["imageKind"] = json!("fixed-page");
                chapter["paragraphs"][0]["imageWidth"] = json!(row.get::<_, Option<u32>>(9)?);
                chapter["paragraphs"][0]["imageHeight"] = json!(row.get::<_, Option<u32>>(10)?);
                chapter["imageUrl"] = json!(true);
                chapter["paragraphs"][0]["imageUrl"] = json!(format!("item{index}"));
            }
            for (position, n) in images {
                chapter["paragraphs"][position]["imageKind"] = json!("illustration");
                chapter["paragraphs"][position]["imageUrl"] = json!(format!("image{index}_{n}"));
            }
            if local_epub {
                let status = if let Some(
                    status @ (publisher::Status::ReselectRequired | publisher::Status::ParseFailed),
                ) = report
                {
                    status
                } else {
                    publisher::attach(
                        p,
                        book,
                        &mut chapter,
                        &mut pages,
                        #[cfg(target_os = "android")]
                        app,
                    )
                    .unwrap_or(publisher::Status::ParseFailed)
                };
                publisher::set_status(&mut chapter, status);
            }
            out.push(chapter);
        }
        drop(rows);
        drop(st);

        if version >= 1 && generation > 0 {
            semantics::attach(p, book, generation, &mut out)?;
        } else {
            for chapter in &mut out {
                chapter["semanticGeneration"] = json!(generation);
            }
        }
        // A published generation can cover only part of a migrated book.
        attach_epub_notes(p, book, chapter_index, &mut out)?;
        snapshot.commit()?;
        if check_upgrade && local_epub {
            let _ = illustrations::schedule(
                p,
                book,
                chapter_index,
                #[cfg(target_os = "android")]
                app,
            );
        }
        let mut window_id = None;
        if !pages.is_empty() {
            let token = self.host.open_pages(&reference, pages)?;
            for ch in &mut out {
                if let Some(fonts) = ch
                    .get_mut("publisher")
                    .and_then(|p| p["fonts"].as_object_mut())
                {
                    for key in fonts.values_mut() {
                        if let Some(name) = key.as_str() {
                            *key = json!(url(&token, name));
                        }
                    }
                }
                for para in ch["paragraphs"].as_array_mut().unwrap() {
                    for field in ["inlineImages", "additionalBlockImages"] {
                        let Some(slots) = para.get_mut(field).and_then(V::as_array_mut) else {
                            continue;
                        };
                        for slot in slots {
                            for field in ["url", "maskUrl"] {
                                if let Some(key) = slot[field].as_str() {
                                    slot[field] = json!(url(&token, key));
                                }
                            }
                        }
                    }
                    if let Some(key) = para["imageUrl"].as_str() {
                        para["imageUrl"] = json!(url(&token, key))
                    }
                }
                let idx = ch["index"].as_u64().expect("chapter ordinal");
                if ch["html"].as_str().is_some_and(|h| h.contains("psimg:")) {
                    let session = token.clone();
                    ch["html"] = V::String(sanitize_images(
                        ch["html"].as_str().unwrap_or_default(),
                        move |src| {
                            Some(url(&session, &format!("image{idx}_{}", image_index(src)?)))
                        },
                    ));
                }
                if ch["imageUrl"] == true {
                    ch["imageUrl"] = json!(url(&token, &format!("item{}", ch["index"])));
                }
            }

            window_id = Some(token);
        }
        if let Err(error) = self.part(book) {
            if let Some(token) = &window_id {
                self.host.close(token);
            }
            return Err(error);
        }
        Ok((V::Array(out), window_id))
    }
}
pub fn root_item(p: &Partition, uri: &str) -> Result<V> {
    let hash = format!("{:x}", Sha256::digest(uri));
    let (time,count)=p.db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ',updated_at/1000,'unixepoch'),(SELECT count(*) FROM file_bindings WHERE substr(uri,1,length(?1))=?1 AND (substr(uri,length(?1)+1,1) IN ('/',char(92)) OR substr(?1,-1) IN ('/',char(92)))) FROM watch_roots WHERE uri=?1",[uri],|r|Ok((r.get::<_,String>(0)?,r.get::<_,usize>(1)?)))?;
    Ok(
        json!({"id":hash,"path":Path::new(uri).file_name().unwrap_or_default().to_string_lossy(),"bookCount":count,"lastScannedAt":time}),
    )
}
pub fn roots(p: &Partition, a: &V) -> Result<V> {
    let mut items = vec![];
    for row in
        p.db.prepare("SELECT uri FROM watch_roots")?
            .query_map([], |r| r.get::<_, String>(0))?
    {
        let uri = row?;
        let v = root_item(p, &uri)?;
        if a["id"] == v["id"] {
            p.db.execute("DELETE FROM watch_roots WHERE uri=?", [uri])?;
            return Ok(V::Null);
        }
        items.push(v)
    }
    Ok(V::Array(items))
}
fn partition_name(p: &Partition) -> &'static str {
    if p.scope == "device" {
        "personal"
    } else {
        "account"
    }
}

fn mark_owner<'a>(
    c: &'a Client,
    key: &str,
    partition: Option<String>,
) -> Result<Option<&'a Partition>> {
    ensure!(
        matches!(partition.as_deref(), None | Some("personal" | "account")),
        "partition"
    );
    let mut owner = None;
    for p in c.parts() {
        if partition
            .as_deref()
            .is_some_and(|name| name != partition_name(p))
        {
            continue;
        }
        if p.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM marks WHERE id=? AND owned=1)",
            [key],
            |r| r.get::<_, bool>(0),
        )? {
            ensure!(owner.is_none(), "ambiguous mark partition");
            owner = Some(p);
        }
    }
    Ok(owner)
}

// ReaderSelection enforces its quote limit in JavaScript UTF-16 units.
// Older clients sent their requested public visibility even after skipping
// publication. Normalize both writes and reads of those existing rows.
fn normalize_publication(mark: &mut V) {
    let oversized = mark["exact"]
        .as_str()
        .is_some_and(|quote| quote.encode_utf16().nth(1000).is_some());
    if oversized || mark["publicationStatus"] == "unpublished" {
        mark["visibility"] = json!("private_self");
        mark["publicationStatus"] = json!("unpublished");
    }
}

fn custom_color(value: &V) -> Option<String> {
    let hex = value.as_str()?.strip_prefix('#')?;
    (hex.len() == 6 && hex.bytes().all(|c| c.is_ascii_hexdigit()))
        .then(|| format!("#{}", hex.to_ascii_uppercase()))
}

type TitlePosition = (u64, u64, u64);

#[derive(Default)]
struct BookTitles {
    logical: BTreeMap<TitlePosition, String>,
    physical: HashMap<u64, String>,
}

impl BookTitles {
    fn load(p: &Partition, book: &str) -> Result<Self> {
        let mut titles = Self::default();
        let Some(catalog) = window::read_catalog(&p.db, book)? else {
            return Ok(titles);
        };
        let parents: HashMap<_, _> = catalog.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        for node in &catalog.nodes {
            let Some(target) = &node.target else {
                continue;
            };
            let position = (
                target.chapter_index as u64,
                target.paragraph_index.unwrap_or_default() as u64,
                target.start_utf16.unwrap_or_default() as u64,
            );
            let mut ancestor = node;
            while !ancestor.count_as_chapter && ancestor.kind != "chapter" {
                let Some(parent) = ancestor.parent_id.as_deref().and_then(|id| parents.get(id))
                else {
                    break;
                };
                if parent.depth >= ancestor.depth {
                    break;
                }
                ancestor = parent;
            }
            let title = if node.title_source != "continuation"
                && ancestor.title != node.title
                && (ancestor.count_as_chapter || ancestor.kind == "chapter")
            {
                format!("{} · {}", ancestor.title, node.title)
            } else {
                node.title.clone()
            };
            // In TOC order a child at its parent's start is more specific.
            titles.logical.insert(position, title);
        }
        Ok(titles)
    }

    fn title(&mut self, p: &Partition, book: &str, point: TitlePosition) -> Result<&str> {
        if let Some((_, title)) = self.logical.range(..=point).next_back() {
            return Ok(title);
        }
        let title = match self.physical.entry(point.0) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let row: Option<(String, Option<String>)> = p.db.prepare_cached(
                    "SELECT coalesce(title,''),title_meta_json FROM spine_items WHERE book_id=? AND ordinal=?",
                )?.query_row(params![book, point.0], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
                let (title, meta) = row.unwrap_or_default();
                let safe = navigation_metadata(&title, point.0 as usize, meta, &[]);
                entry.insert(
                    safe["navigationTitle"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                )
            }
        };
        Ok(title)
    }
}

// Scope caches to one response and partition. A later generation or account
// must never inherit titles from a previous read of the same book id.
#[derive(Default)]
struct NavigationTitles(HashMap<String, BookTitles>);

impl NavigationTitles {
    fn apply(&mut self, p: &Partition, item: &mut V) -> Result<()> {
        let point = (
            item["chapterIndex"].as_u64().unwrap_or_default(),
            item["paragraphIndex"].as_u64().unwrap_or_default(),
            item["startUtf16"].as_u64().unwrap_or_default(),
        );
        if let Some(book) = item["bookId"].as_str() {
            let titles = match self.0.entry(book.to_owned()) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(BookTitles::load(p, book)?),
            };
            item["chapterTitle"] = json!(titles.title(p, book, point)?);
        } else if let Some(title) = item["chapterTitle"].as_str()
            && (title.contains("[黑幕]") || opening_title(title, "legacy"))
        {
            item["chapterTitle"] = json!(ps_db::safe_chapter_title("", point.0 as usize));
        }
        Ok(())
    }
}

fn marks(c: &Client, p: &Partition, book: Option<&str>) -> Result<Vec<V>> {
    read_marks(c, p, book, None)
}

fn read_marks(c: &Client, p: &Partition, book: Option<&str>, only: Option<&str>) -> Result<Vec<V>> {
    let mut titles = NavigationTitles::default();
    let mut items = Vec::new();
    let base = "SELECT m.id,m.book_id,coalesce(b.title,''),coalesce(b.author,''),m.locator_json,m.quote,m.note,m.color,m.style,m.visibility,m.anchor_state,m.origin_label,strftime('%Y-%m-%dT%H:%M:%fZ',m.updated_at/1000.0,'unixepoch') FROM marks m LEFT JOIN local_books b ON b.id=m.book_id WHERE m.owned=1 AND m.state='active' AND (?1 IS NULL OR m.book_id=?1)";
    let filter = if only.is_some() { " AND m.id=?2" } else { "" };
    let mut st =
        p.db.prepare(&format!("{base}{filter} ORDER BY m.updated_at DESC"))?;
    let mut rows = if let Some(id) = only {
        st.query(params![book, id])?
    } else {
        st.query([book])?
    };
    while let Some(r) = rows.next()? {
        let s = |i| r.get::<_, String>(i).unwrap_or_default();
        let loc = serde_json::from_str::<V>(&s(4)).unwrap_or_default();
        let mut v = json!({"id":s(0),"bookId":r.get::<_,Option<String>>(1)?,"bookTitle":s(2),"bookAuthor":s(3),"chapterIndex":0,"chapterKey":"","chapterTitle":"","paragraphIndex":0,"startUtf16":0,"endUtf16":0,"exact":s(5),"prefix":"","suffix":"","note":s(6),"color":s(7),"style":s(8),"visibility":s(9),"anchorState":if s(10)=="anchored"{"attached".into()}else{s(10)},"originLabel":s(11),"createdAt":s(12),"updatedAt":s(12)});
        if let Some(color) = custom_color(&loc["customColor"]) {
            v["customColor"] = json!(color);
        }
        for k in [
            "chapterIndex",
            "chapterKey",
            "chapterTitle",
            "paragraphIndex",
            "startUtf16",
            "endUtf16",
            "prefix",
            "suffix",
            "createdAt",
            "bookTitle",
            "bookAuthor",
        ] {
            if !loc[k].is_null() {
                v[k] = loc[k].clone()
            }
        }
        titles.apply(p, &mut v)?;
        if loc["publicationStatus"] == "unpublished" {
            v["publicationStatus"] = json!("unpublished");
        }
        normalize_publication(&mut v);
        if loc["spans"].is_array() && v["anchorState"] != "detached" {
            v["spans"] = loc["spans"].clone();
        }
        v["partition"] = json!(partition_name(p));
        items.push(v)
    }
    drop(rows);
    drop(st);
    // Recheck after the SQLite read snapshot closes, including failed denial writes.
    if p.scope != "device" {
        let mut blocked = HashMap::new();
        for item in &items {
            if let Some(id) = item["bookId"].as_str()
                && !blocked.contains_key(id)
            {
                blocked.insert(id.to_owned(), c.denied(p, id)?);
            }
        }
        items.retain_mut(|item| {
            if item["bookId"]
                .as_str()
                .is_some_and(|id| blocked.get(id) == Some(&true))
                || item["bookId"].is_null()
            {
                if item["note"]
                    .as_str()
                    .is_none_or(|note| note.trim().is_empty())
                {
                    return false;
                }
                item["bookId"] = V::Null;
                item.as_object_mut().unwrap().remove("spans");
                for field in [
                    "bookTitle",
                    "bookAuthor",
                    "chapterKey",
                    "chapterTitle",
                    "exact",
                    "prefix",
                    "suffix",
                    "originLabel",
                ] {
                    item[field] = json!("");
                }
                for field in ["chapterIndex", "paragraphIndex", "startUtf16", "endUtf16"] {
                    item[field] = json!(0);
                }
                item["visibility"] = json!("private_self");
                item["anchorState"] = json!("detached");
            }
            true
        });
    }
    Ok(items)
}
pub fn execute(c: &Client, name: &str, a: &V) -> Result<V> {
    let book = a["bookId"].as_str();
    let mut out = vec![];
    match name {
        "reader_save_progress" => {
            let input = &a["params"];
            let b = text(input, "bookId")?;
            let p = c.part(b)?;
            if p.scope != "device" {
                reading_sync::save_account(p, b, input, &c.reconciler)?;
                reading_sync::schedule(c, Some(b));
                return Ok(V::Null);
            }
            positions::save(p, b, input)?;
            return Ok(V::Null);
        }
        "reader_search_fts" => {
            // Keep string queries returning an array. A book-scoped structured
            // query {term, cursor: {chapterIndex, paragraphIndex, direction}}
            // returns {hits, hasMore} without expanding the IPC allowlist.
            if a["query"].is_object() {
                let query = &a["query"];
                let id = book.context("book")?;
                let p = c.part(id)?;
                let cursor = serde_json::from_value(query["cursor"].clone())?;
                let page = p.search_page(Some(id), text(query, "term")?, cursor)?;
                let mut result = serde_json::to_value(page)?;
                let mut titles = NavigationTitles::default();
                for hit in result["hits"].as_array_mut().context("search hits")? {
                    titles.apply(p, hit)?;
                }
                // Do not expose hits or the truncation flag after a live denial.
                c.ensure_readable(p, id)?;
                return Ok(result);
            }
            let mut personal_hits = Vec::new();
            let mut account_hits = Vec::new();
            for p in c.parts() {
                let mut titles = NavigationTitles::default();
                for hit in p.search(book, text(a, "query")?)? {
                    if p.scope == "device" {
                        let mut item = json!(hit);
                        titles.apply(p, &mut item)?;
                        personal_hits.push(item);
                    } else {
                        let local_id = hit.book_id.clone();
                        let reference = Client::book_reference(p, &local_id)?
                            .unwrap_or_else(|| local_id.clone());
                        if !p.is_book_denied(&local_id)? && !p.is_book_denied(&reference)? {
                            let mut item = json!(hit);
                            titles.apply(p, &mut item)?;
                            account_hits.push((item, local_id, reference));
                        }
                    }
                }
            }
            if !account_hits.is_empty() {
                let gate = c.reconciler.lock().unwrap();
                account_hits.retain(|(_, local_id, reference)| {
                    !gate.denied(local_id) && !gate.denied(reference)
                });
            }
            out.extend(personal_hits);
            out.extend(account_hits.into_iter().map(|(hit, _, _)| hit));
        }
        "reader_list_marks" => {
            for p in c.parts() {
                out.extend(marks(c, p, book)?)
            }
        }
        "reader_upsert_mark" => {
            let mut m = a["mark"].clone();
            let key = text(&m, "id")?.to_owned();
            let p = if let Some(b) = m["bookId"].as_str() {
                c.part(b)?
            } else {
                let partition: Option<String> = serde_json::from_value(m["partition"].clone())?;
                let p = mark_owner(c, &key, partition)?.context("detached")?;
                ensure!(
                    p.db.query_row(
                        "SELECT book_id IS NULL FROM marks WHERE id=?",
                        [&key],
                        |r| r.get::<_, bool>(0)
                    )?,
                    "detached"
                );
                p
            };
            if !m["createdAt"].is_string() {
                m["createdAt"] = json!(now())
            }
            if let Some(color) = m.get("customColor") {
                m["customColor"] = json!(custom_color(color).context("invalid mark color")?);
            }
            normalize_publication(&mut m);
            let state = match m["anchorState"].as_str() {
                Some("needs_relocation") => "needs_relocation",
                Some("detached") => "detached",
                _ => "anchored",
            };
            let account_book = if p.scope != "device" {
                if let Some(book_id) = m["bookId"].as_str() {
                    Some((
                        book_id.to_owned(),
                        Client::book_reference(p, book_id)?.context("book")?,
                    ))
                } else {
                    None
                }
            } else {
                None
            };
            let tx = p.db.unchecked_transaction()?;
            tx.execute("INSERT INTO marks(id,book_id,kind,anchor_state,locator_json,quote,note,color,style,visibility,updated_at) VALUES(?,?,'highlight',?,?,?,?,?,?,?,unixepoch()*1000) ON CONFLICT(id) DO UPDATE SET locator_json=excluded.locator_json,note=excluded.note,color=excluded.color,style=excluded.style,visibility=excluded.visibility,updated_at=excluded.updated_at,revision=revision+1 WHERE marks.owned=1 AND marks.book_id IS excluded.book_id",params![key,m["bookId"].as_str(),state,m.to_string(),m["exact"].as_str(),m["note"].as_str(),m["color"].as_str(),m["style"].as_str(),m["visibility"].as_str()])?;
            if let Some((book_id, reference)) = account_book {
                let _gate = lock_readable(&c.reconciler, &book_id, &reference)?;
                tx.commit()?;
            } else {
                tx.commit()?;
            }
            return read_marks(c, p, m["bookId"].as_str(), Some(&key))?
                .into_iter()
                .find(|v| v["id"] == key)
                .context("mark");
        }
        "reader_delete_mark" => {
            let partition: Option<String> = serde_json::from_value(a["partition"].clone())?;
            let key = text(a, "markId")?;
            if let Some(p) = mark_owner(c, key, partition)? {
                p.db.execute("DELETE FROM marks WHERE owned=1 AND id=?", [key])?;
            }
            return Ok(V::Null);
        }
        "reader_list_bookmarks" => {
            let p = c.part(book.context("book")?)?;
            out = positions::bookmarks(p, book.context("book")?)?;
            let mut titles = NavigationTitles::default();
            for item in &mut out {
                titles.apply(p, item)?;
            }
            c.ensure_readable(p, book.context("book")?)?;
        }
        "reader_toggle_bookmark" => {
            let i = &a["input"];
            let b = text(i, "bookId")?;
            let p = c.part(b)?;
            if p.scope != "device" {
                let added = reading_sync::toggle_account(p, b, i, &c.reconciler)?;
                reading_sync::schedule(c, Some(b));
                return Ok(json!(added));
            }
            return Ok(json!(positions::toggle(p, b, i)?));
        }
        "stats_get_summary" => return stats_archive(c, None, None, None),
        "storage_get_usage" | "storage_clear_cache" => {
            return storage::usage(c, name == "storage_clear_cache", a, None);
        }
        _ => anyhow::bail!("command"),
    }
    Ok(V::Array(out))
}

#[cfg(all(test, desktop))]
fn test_client(root: &Path) -> Result<Client> {
    let personal = Partition::open(&root.join("personal"), "device")?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(desktop)]
    #[test]
    fn co_reading_prose_uses_account_images_without_an_archive() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut c = test_client(root.path())?;
        let account = Partition::open(&root.path().join("account"), "acct:reader")?;
        account.db.execute_batch(
            r#"INSERT INTO local_books(id,remote_ref,source_kind,stable_identity,title,format,created_at,enrolled)
               VALUES('b','b','reading_book','reading:slug','Book','EPUB',1,1);
               INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,html,paragraphs_json)
               VALUES('s','b',0,'chapter','chapter-1',1,'<p>正文</p><p><img src="psimg:0"></p>','["正文",""]');
               INSERT INTO spine_images(spine_id,ordinal,href) VALUES('s',0,'psimg:0');
               INSERT INTO spine_image_slots(spine_id,occurrence,image_ordinal,paragraph_index,kind)
               VALUES('s',0,0,1,'illustration');"#,
        )?;
        c.account = Some(account);

        let pending = c.load_window("b", &json!({"mode":"open"}))?;
        let chapter = &pending["chapters"][0];
        assert_eq!(chapter["paragraphs"][0]["text"], "正文");
        assert!(chapter["paragraphs"][1]["imageUrl"].is_null());
        assert!(pending.get("windowId").is_none());

        let p = c.account.as_ref().unwrap();
        let png = include_bytes!("../icons/32x32.png");
        std::fs::write(p.dir.join("reading/art.png"), png)?;
        p.db.execute(
            "INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state,canonical_chapter_slug,origin)
             VALUES('art','b','illustration','reading/art.png',?,'art','image/png','ready','s','00000000')",
            [png.len()],
        )?;
        let ready = c.load_window("b", &json!({"mode":"chapter","chapterIndex":0}))?;
        let figure = &ready["chapters"][0]["paragraphs"][1];
        assert_eq!(figure["imageKind"], "illustration");
        let url = figure["imageUrl"]
            .as_str()
            .context("missing account image")?;
        assert_eq!(c.host.handle(url)?.body.bytes, png);
        Ok(())
    }

    #[test]
    fn missing_archive_is_attempted_once_per_binding() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(root.path(), "device")?;
        p.db.execute_batch(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
            VALUES('book','local','book','book','EPUB',0);
            INSERT INTO file_bindings(book_id,uri,fingerprint) VALUES('book','missing.epub','a');
            INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid,html)
            VALUES('a','book',0,'chapter','a',0,'text'),('b','book',1,'chapter','b',1,'<img>')",
        )?;
        assert!(repair_candidate(&p, "book", Some(0))?.is_none());
        assert!(repair_candidate(&p, "book", Some(1))?.is_some());
        assert!(repair_candidate(&p, "book", None)?.is_none());
        p.db.execute("UPDATE file_bindings SET fingerprint='b'", [])?;
        assert!(repair_candidate(&p, "book", None)?.is_some());
        assert!(repair_candidate(&p, "book", Some(1))?.is_none());
        reset_repair(&p, "book");
        assert!(repair_candidate(&p, "book", Some(1))?.is_some());
        Ok(())
    }

    #[test]
    fn device_bookmarks_keep_siblings_on_retries_and_stale_deletes() -> Result<()> {
        let root = tempfile::tempdir()?;
        let p = Partition::open(root.path(), "device")?;
        p.db.execute(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at)
             VALUES('book','local','book','Book','TXT',0)",
            [],
        )?;
        let legacy =
            json!({"chapterIndex":0,"chapterKey":"ch-0","chapterTitle":"A","excerpt":"same"});
        let mut positioned = legacy.clone();
        positioned["paragraphIndex"] = json!(2);
        positioned["offsetUtf16"] = json!(9);
        assert!(positions::toggle(&p, "book", &legacy)?);
        assert!(positions::toggle(&p, "book", &positioned)?);
        assert!(positions::toggle(&p, "book", &positioned)?);
        positioned["startUtf16"] = json!(21);
        positioned["excerpt"] = json!("updated");
        assert!(positions::toggle(&p, "book", &positioned)?);
        positioned["startUtf16"] = json!(34);
        assert!(positions::toggle(&p, "book", &positioned)?);
        let items = positions::bookmarks(&p, "book")?;
        assert_eq!(items.len(), 3);
        assert!(items.iter().any(|m| m["startUtf16"] == 34));
        let mark = items.iter().find(|m| m["startUtf16"] == 21).unwrap();
        assert_eq!(mark["excerpt"], "updated");
        assert!(mark.get("offsetUtf16").is_none());
        let selected: String = p.db.query_row(
            "SELECT id FROM bookmarks WHERE instr(id,'rb:2:9:')=1",
            [],
            |r| r.get(0),
        )?;
        let count = || {
            p.db.query_row("SELECT count(*) FROM bookmarks", [], |r| {
                r.get::<_, usize>(0)
            })
        };
        let mut remove = json!({"chapterIndex":1,"chapterKey":"ch-0","bookmarkId":selected});
        assert!(!positions::toggle(&p, "book", &remove)?);
        assert_eq!(count()?, 3);
        remove["chapterIndex"] = json!(0);
        assert!(!positions::toggle(&p, "book", &remove)?);
        assert!(!positions::toggle(&p, "book", &remove)?);
        assert_eq!(count()?, 2);
        assert!(!positions::toggle(&p, "book", &legacy)?);
        assert_eq!(count()?, 1);
        let items = positions::bookmarks(&p, "book")?;
        assert_eq!(items[0]["startUtf16"], 34);
        let mut sibling = positioned.clone();
        sibling["paragraphIndex"] = json!(3);
        sibling["startUtf16"] = V::Null;
        assert!(positions::toggle(&p, "book", &sibling)?);
        let items = positions::bookmarks(&p, "book")?;
        let other = items.iter().find(|m| m["paragraphIndex"] == 3).unwrap();
        assert_eq!(other["startUtf16"], 9);
        sibling["bookmarkId"] = other["id"].clone();
        assert!(!positions::toggle(&p, "book", &sibling)?);
        assert_eq!(positions::bookmarks(&p, "book")?[0]["startUtf16"], 34);
        // Older device data can have only a preference or only an rb: id.
        p.db.execute("UPDATE bookmarks SET id='old'", [])?;
        p.db.execute(
            "UPDATE preferences SET key='bookmark.locator:old' WHERE key LIKE 'bookmark.locator:%'",
            [],
        )?;
        assert!(positions::toggle(&p, "book", &positioned)?);
        assert_eq!(count()?, 1);
        assert_eq!(positions::bookmarks(&p, "book")?[0]["startUtf16"], 34);
        p.db.execute("UPDATE bookmarks SET id='rb:4:3:restored'", [])?;
        assert_eq!(positions::bookmarks(&p, "book")?[0]["paragraphIndex"], 4);
        Ok(())
    }

    #[test]
    fn note_offsets_respect_utf16_boundaries() {
        let line = "甲𠮷乙";
        assert!(matches_label(line, 1, 3, "𠮷"));
        assert!(matches_label(line, 3, 4, "乙"));
        assert!(!matches_label(line, 1, 2, "𠮷"));
        assert!(!matches_label(line, 2, 3, "乙"));
        assert!(!matches_label(line, 3, 5, "乙"));
        assert!(!matches_label(line, 3, 3, ""));
    }

    #[test]
    fn text_chapters_fall_back_only_when_the_cache_has_no_readable_text() {
        for stored in ["[]", "null", r#"[" "]"#] {
            assert_eq!(text_lines(stored, "<p>正文</p>"), ["正文"]);
        }
        assert_eq!(text_lines(r#"["", "正文"]"#, "<p>旧文</p>"), ["", "正文"]);
    }

    #[cfg(desktop)]
    #[test]
    fn oversized_quote_stays_private_in_storage_and_on_readback() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let c = Client {
            root: temp.path().to_owned(),
            personal: Partition::open(&temp.path().join("personal"), "device")?,
            account: Some(Partition::open(
                &temp.path().join("account"),
                "acct:reader",
            )?),
            vault: ps_keystore::native::SystemStore,
            host: Default::default(),
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: true,
        };
        let p = c.account.as_ref().unwrap();
        p.db.execute(
            "INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,enrolled)
             VALUES('b','reading_book','b','Book','TXT',0,1)", [],
        )?;
        let mut mark = json!({"id":"m","bookId":"b","visibility":"public","note":"mine",
            "exact":"x".repeat(1000)});
        normalize_publication(&mut mark);
        assert_eq!(mark["visibility"], "public");
        assert!(mark.get("publicationStatus").is_none());
        mark["exact"] = json!(format!("{}\u{20000}", "x".repeat(999)));
        mark["customColor"] = json!("url(x)");
        assert!(execute(&c, "reader_upsert_mark", &json!({"mark":mark})).is_err());
        mark["customColor"] = json!("#aa01b2");
        let saved = execute(&c, "reader_upsert_mark", &json!({"mark":mark}))?;
        assert_eq!(saved["customColor"], "#AA01B2");
        assert_eq!(saved["visibility"], "private_self");
        assert_eq!(saved["publicationStatus"], "unpublished");
        let persisted: bool = p.db.query_row(
            "SELECT visibility='private_self'
             AND json_extract(locator_json,'$.visibility')='private_self'
             AND json_extract(locator_json,'$.publicationStatus')='unpublished'
             FROM marks WHERE id='m'",
            [],
            |r| r.get(0),
        )?;
        assert!(persisted);
        let listed = execute(&c, "reader_list_marks", &json!({"bookId":"b"}))?;
        assert_eq!(listed[0], saved);
        // Legacy public rows written by clients that skipped publication.
        p.db.execute("UPDATE marks SET visibility='public',locator_json='{}'", [])?;
        let listed = execute(&c, "reader_list_marks", &json!({"bookId":"b"}))?;
        assert_eq!(listed[0]["visibility"], "private_self");
        assert_eq!(listed[0]["publicationStatus"], "unpublished");
        Ok(())
    }

    #[test]
    fn untrusted_image_headers_are_bounded() {
        assert!(ps_reader_host::image_pixels(5000, 5000).is_ok());
        assert!(ps_reader_host::image_pixels(5000, 5001).is_err());
        assert!(ps_reader_host::image_pixels(0, 16).is_err());
        assert!(checked_image(b"<svg/>".to_vec()).is_err());
        assert!(checked_image(b"GIF89a\xff\xff\xff\xff\0\0\0".to_vec()).is_err());
        assert!(checked_image(b"\xff\xd8\xff\xc0\0\x08\x08\xff\xff\xff\xff\x01".to_vec()).is_err());
        assert!(checked_image(b"RIFF\xff\xff\xff\xffWEBP".to_vec()).is_err());
        assert!(checked_image(b"\x89PNG\r\n\x1a\n".to_vec()).is_err());
    }

    #[cfg(desktop)]
    #[test]
    fn denied_notes_drop_context_and_colliding_deletes_require_partition() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().to_owned();
        let library = ps_db::Library::open(&root, "reader")?;
        let c = Client {
            personal: library.personal,
            account: Some(library.account),
            vault: ps_keystore::native::SystemStore,
            root,
            host: Default::default(),
            sessions: Default::default(),
            reconciler: Default::default(),
            epoch: Default::default(),
            verified: false,
        };
        let account = c.account.as_ref().unwrap();
        account.db.execute_batch("INSERT INTO local_books(id,remote_ref,source_kind,stable_identity,title,format,created_at,enrolled)
            VALUES('book','ref','reading_book','reading:slug','Title','COREADING',0,1);
            INSERT INTO marks(id,book_id,kind,note,quote,locator_json,updated_at) VALUES
            ('same','book','note','mine','restricted','{\"prefix\":\"restricted\",\"suffix\":\"restricted\",\"spans\":[{\"paragraphIndex\":7}]}',1),
            ('empty','book','highlight',null,'restricted',null,2);")?;
        c.personal.db.execute_batch(
            "INSERT INTO marks(id,kind,note,updated_at) VALUES('same','note','personal',1)",
        )?;
        account.record_denied_book("ref", Some("slug"), "taken_down")?;
        assert!(c.part("book").is_err());
        let rows = marks(&c, account, None)?;
        assert!(read_marks(&c, account, None, Some("absent"))?.is_empty());
        assert_eq!(read_marks(&c, account, None, Some("same"))?.len(), 1);
        assert_eq!(rows.len(), 1);
        assert!(!rows[0].to_string().contains("restricted"));
        assert_eq!(rows[0]["note"], "mine");
        assert!(rows[0].get("spans").is_none());
        assert_eq!(rows[0]["partition"], "account");
        assert!(execute(&c, "reader_delete_mark", &json!({"markId":"same"})).is_err());
        assert!(
            execute(
                &c,
                "reader_delete_mark",
                &json!({"markId":"same","partition":"all"})
            )
            .is_err()
        );
        execute(
            &c,
            "reader_delete_mark",
            &json!({"markId":"same","partition":"account"}),
        )?;
        assert!(marks(&c, account, None)?.is_empty());
        assert_eq!(marks(&c, &c.personal, None)?.len(), 1);
        Ok(())
    }
}
