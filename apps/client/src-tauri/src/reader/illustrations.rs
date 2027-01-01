use super::*;
use anyhow::bail;
use std::sync::LazyLock;
use std::sync::mpsc;

const SLOT_METADATA: &[(&str, &str)] = &[
    ("semantic", "semantic"),
    ("placement", "placement"),
    ("action", "action"),
    ("confidence", "confidence"),
    ("size_source", "sizeSource"),
    ("display_width_em", "displayWidthEm"),
    ("display_height_em", "displayHeightEm"),
    ("vertical_align", "verticalAlign"),
    ("classifier_version", "classifierVersion"),
    ("target_ref_id", "targetRefId"),
];

fn slot_columns(db: &rusqlite::Connection) -> rusqlite::Result<BTreeSet<String>> {
    db.prepare_cached("SELECT name FROM pragma_table_info('spine_image_slots')")?
        .query_map([], |row| row.get(0))?
        .collect()
}

pub(super) fn slots(p: &Partition, spine: &str) -> Result<Vec<V>> {
    read_slots(&p.db, spine)
}

fn read_slots(db: &rusqlite::Connection, spine: &str) -> Result<Vec<V>> {
    use rusqlite::types::ValueRef;
    // Only project known columns. A v4 database may have none of these.
    let columns = slot_columns(db)?;
    let mut projection = String::new();
    let mut fields = Vec::new();
    for &(column, field) in SLOT_METADATA {
        if columns.contains(column) {
            projection.push_str(",x.");
            projection.push_str(column);
            fields.push(field);
        }
    }
    let mut stmt = db.prepare_cached(&format!(
        "SELECT x.occurrence,x.image_ordinal,x.paragraph_index,x.offset_utf16,
                x.kind,x.alt,i.width,i.height{projection}
         FROM spine_image_slots x JOIN spine_images i
           ON i.spine_id=x.spine_id AND i.ordinal=x.image_ordinal
         WHERE x.spine_id=? ORDER BY x.occurrence"
    ))?;
    let rows = stmt.query_map([spine], |row| {
        let offset = match row.get_ref(3)? {
            ValueRef::Integer(n) if n >= 0 => Some(n),
            _ => None,
        };
        let mut slot = json!({
            "occurrence": row.get::<_,usize>(0)?,
            "ordinal": row.get::<_,usize>(1)?,
            "paragraph": row.get::<_,usize>(2)?,
            "offsetUtf16": offset,
            "kind": row.get::<_,String>(4)?,
            "alt": row.get::<_,String>(5)?,
            "width": row.get::<_,Option<u32>>(6)?,
            "height": row.get::<_,Option<u32>>(7)?,
        });
        for (i, &field) in fields.iter().enumerate() {
            slot[field] = match row.get_ref(8 + i)? {
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(_) => json!(row.get::<_, String>(8 + i)?),
                _ => continue,
            };
        }
        Ok(slot)
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn inline_offset(para: &V, slot: &V) -> Option<usize> {
    let text = para["text"].as_str()?;
    let valid = |value: &V| {
        let offset = usize::try_from(value.as_u64()?).ok()?;
        positions::is_boundary(text, offset).then_some(offset)
    };
    if let Some(offset) = valid(&slot["offsetUtf16"]) {
        return Some(offset);
    }
    // An image ordinal may occur more than once, even within this paragraph.
    let occurrence = slot["occurrence"].as_u64()?;
    let mut recovered = None;
    for reference in para["inlineRefs"].as_array()? {
        let anchor = &reference["anchor"];
        if anchor["type"] == "image"
            && anchor["occurrence"].as_u64() == Some(occurrence)
            && let Some(offset) = valid(&anchor["offsetUtf16"])
        {
            if recovered.is_some_and(|old| old != offset) {
                return None;
            }
            recovered = Some(offset);
        }
    }
    recovered
}

fn glyph_loader(pages: &mut HashMap<String, Loader>, key: &str, mask: &str) -> Option<V> {
    if !pages.contains_key(mask) {
        let shared = Arc::new(pages.remove(key)?);
        let original = shared.clone();
        let cache = std::sync::OnceLock::<Vec<u8>>::new();
        pages.insert(key.to_owned(), Box::new(move || original()));
        pages.insert(
            mask.to_owned(),
            Box::new(move || {
                if let Some(bytes) = cache.get() {
                    return Ok(Resource {
                        mime: "image/png".into(),
                        bytes: bytes.clone(),
                    });
                }
                let resource = shared()?;
                let Ok(bytes) = ps_importer::glyph_mask(&resource.bytes) else {
                    // Masking is optional. Keep the original loader and MIME intact.
                    return Ok(resource);
                };
                let _ = cache.set(bytes.clone());
                Ok(Resource {
                    mime: "image/png".into(),
                    bytes,
                })
            }),
        );
    }
    Some(json!(mask))
}

pub(super) fn attach(
    ch: &mut V,
    pages: &mut HashMap<String, Loader>,
    index: usize,
    slots: Vec<V>,
) -> Result<()> {
    for mut slot in slots {
        let n = slot["ordinal"].as_u64().context("image index")?;
        let key = format!("image{index}_{n}");
        let paragraph = usize::try_from(slot["paragraph"].as_u64().context("paragraph")?)?;
        let Some(para) = ch["paragraphs"].get_mut(paragraph) else {
            continue;
        };
        // Only a classified block formula may omit its inline coordinate.
        // A damaged marker must never become a full-page illustration.
        if matches!(slot["kind"].as_str(), Some("illustration" | "fixed-page"))
            || (slot["kind"] == "formula" && slot["placement"] == "block")
        {
            if pages.contains_key(&key) {
                para["imageUrl"] = json!(key);
                para["imageKind"] = slot["kind"].clone();
                para["imageWidth"] = slot["width"].clone();
                para["imageHeight"] = slot["height"].clone();
                para["imageOccurrence"] = slot["occurrence"].clone();
                para["imageMetadata"] = slot;
            }
            continue;
        }

        // A legacy chapter may already carry the old all-block assignment.
        // Never erase a classified figure sharing this resource.
        if para["imageUrl"].as_str() == Some(key.as_str())
            && !matches!(
                para["imageKind"].as_str(),
                Some("illustration" | "fixed-page")
            )
            && para["imageMetadata"]["placement"] != "block"
            && let Some(fields) = para.as_object_mut()
        {
            for field in [
                "imageUrl",
                "imageKind",
                "imageWidth",
                "imageHeight",
                "imageOccurrence",
                "imageMetadata",
            ] {
                fields.remove(field);
            }
        }
        let offset = inline_offset(para, &slot);
        if let Some(offset) = offset {
            slot["offsetUtf16"] = json!(offset);
        } else if let Some(object) = slot.as_object_mut() {
            object.remove("offsetUtf16");
        }
        if pages.contains_key(&key) {
            if slot["kind"] == "glyph"
                && offset.is_some()
                && let Some(mask) = glyph_loader(pages, &key, &format!("glyph_mask_{index}_{n}"))
            {
                slot["maskUrl"] = mask;
            }
            slot["url"] = json!(key);
        }
        if offset.is_none() || slot["url"].is_null() {
            slot["recovery"] = json!(true);
            slot["needsRepair"] = json!(true);
        }
        if !para["inlineImages"].is_array() {
            para["inlineImages"] = json!([]);
        }
        para["inlineImages"]
            .as_array_mut()
            .context("inline images")?
            .push(slot);
    }
    Ok(())
}

fn binding(p: &Partition, book: &str) -> Result<(String, bool)> {
    ensure!(p.scope == "device");
    Ok(p.db.query_row("SELECT uri,storage_mode='copy' FROM file_bindings f JOIN local_books b ON b.id=f.book_id WHERE b.id=? AND b.format IN ('EPUB','FIXED_EPUB') AND b.status!='taken_down' AND b.availability='ready' AND f.status='ready' AND f.fingerprint=b.stable_identity",[book],|r|Ok((r.get(0)?,r.get(1)?)))?)
}
type UpgradeKey = (PathBuf, String);
#[derive(Clone, Copy)]
enum UpgradeOutcome {
    Skipped,
    Committed,
    Failed,
}
type Waiter = mpsc::Sender<UpgradeOutcome>;
static ACTIVE: LazyLock<Mutex<HashMap<UpgradeKey, Vec<Waiter>>>> = LazyLock::new(Default::default);
fn upgraded(book: &str, index: usize) {
    use tauri::Emitter;
    if let Some(app) = UPGRADE_APP.get() {
        let _ = app.emit(
            "ps-book-upgraded",
            json!({"bookId":book,"chapterIndices":[index]}),
        );
    }
}

struct Active(UpgradeKey, UpgradeOutcome);
impl Active {
    fn start(p: &Partition, book: &str, wait: Option<Waiter>) -> Option<Self> {
        let key = (p.dir.clone(), book.to_owned());
        let mut active = ACTIVE.lock().unwrap();
        if let Some(listeners) = active.get_mut(&key) {
            listeners.extend(wait);
            return None;
        }
        active.insert(key.clone(), Vec::new());
        Some(Self(key, UpgradeOutcome::Failed))
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        for waiter in ACTIVE.lock().unwrap().remove(&self.0).unwrap_or_default() {
            let _ = waiter.send(self.1);
        }
    }
}

#[cfg(all(test, desktop))]
pub(super) fn wait_for_upgrade(p: &Partition, book: &str) {
    for _ in 0..500 {
        if !ACTIVE
            .lock()
            .unwrap()
            .contains_key(&(p.dir.clone(), book.to_owned()))
        {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("background EPUB upgrade did not finish");
}

pub(super) fn schedule(
    p: &Partition,
    book: &str,
    chapter: Option<u64>,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<()> {
    let Some(mut active) = Active::start(p, book, None) else {
        return Ok(());
    };
    #[cfg(target_os = "android")]
    let app = app.clone();
    std::thread::Builder::new()
        .name("epub-upgrade".into())
        .spawn(move || {
            let (dir, book) = &active.0;
            active.1 = match run_upgrade(
                dir,
                book,
                chapter,
                #[cfg(target_os = "android")]
                &app,
            ) {
                Ok(outcome) => outcome,
                Err(_) => UpgradeOutcome::Failed,
            };
            drop(active);
        })?;
    Ok(())
}

fn needs_upgrade(db: &rusqlite::Connection, book: &str) -> Result<bool> {
    // A pre-v5 slot has never been classified by the versioned classifier.
    let columns = slot_columns(db)?;
    let classifier = if columns.contains("classifier_version") {
        "coalesce(x.classifier_version,0)"
    } else {
        "0"
    };
    // Header validation may succeed even when intrinsic dimensions cannot
    // be decoded. A current slot with publisher or fallback sizing is final.
    let placement = if columns.contains("placement") {
        "coalesce(x.placement,'inline')"
    } else {
        "'inline'"
    };
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM local_books WHERE id=?1
                       AND (semantic_version<2 OR semantic_generation=0))
         OR NOT EXISTS(SELECT 1 FROM publisher_books WHERE book_id=?1 AND version IN (1,2)
            AND CASE WHEN json_valid(manifest) THEN json_extract(manifest,'$._inline')=4 END)
         OR EXISTS(SELECT 1 FROM spine_items s WHERE s.book_id=?1 AND (
            s.content_version<4 OR s.title_meta_json IS NULL
            OR (s.kind='chapter' AND NOT EXISTS(
                SELECT 1 FROM publisher_chapters c WHERE c.spine_id=s.id
                  AND c.digest='inline4:'||s.content_digest))
            OR EXISTS(SELECT 1 FROM spine_images i WHERE i.spine_id=s.id AND
                 NOT EXISTS(SELECT 1 FROM spine_image_slots x
                 WHERE x.spine_id=i.spine_id AND x.image_ordinal=i.ordinal))
            OR EXISTS(SELECT 1 FROM spine_image_slots x WHERE x.spine_id=s.id AND (
                {classifier}<1 OR ((x.kind IN ('glyph','inline','note-icon')
                   OR (x.kind='formula' AND {placement}<>'block'))
                   AND (typeof(x.offset_utf16)<>'integer' OR x.offset_utf16<0))))))"
    );
    Ok(db.query_row(&sql, [book], |r| r.get(0))?)
}

fn run_upgrade(
    dir: &Path,
    book: &str,
    chapter: Option<u64>,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<UpgradeOutcome> {
    let p = Partition::attach_worker(dir, "device")?;
    p.db.busy_timeout(std::time::Duration::from_millis(10))?;
    if !needs_upgrade(&p.db, book)?
        && publisher::prepare(&p, book)?.is_some()
        && repair_candidate(&p, book, chapter)?.is_none()
    {
        return Ok(UpgradeOutcome::Skipped);
    }
    let (uri, copy) = binding(&p, book)?;
    let mut file = open_archive(
        #[cfg(target_os = "android")]
        app,
        dir,
        &uri,
        copy,
    )?;
    // A window's immutable loaders remain valid until its replacement
    // is bound. release_window and list_book_images retire only the old token.
    positions::guard_reflow(&p.db)?;
    ps_importer::upgrade_epub_prioritized(&p, book, &mut file, chapter.map(|i| i as usize), |i| {
        upgraded(book, i)
    })?;
    // The importer has already committed. A wake-up failure cannot undo it.
    if p.is_book_fts_pending(book).unwrap_or(true)
        && let Some(app) = UPGRADE_APP.get()
    {
        crate::library_ops::wake_fts_worker(app);
    }
    Ok(UpgradeOutcome::Committed)
}
pub(crate) fn upgrade_epub(c: &mut Client, book_id: &str) -> Result<V> {
    let p = c.part(book_id)?;
    loop {
        let (send, recv) = mpsc::channel();
        if let Some(mut active) = Active::start(p, book_id, Some(send)) {
            let (uri, copy) = binding(p, book_id)?;
            let mut file = open_archive(
                #[cfg(target_os = "android")]
                crate::library_ops::READER_APP
                    .get()
                    .context("reader unavailable")?,
                &p.dir,
                &uri,
                copy,
            )?;
            let worker = Partition::attach(&p.dir, "device")?;
            positions::guard_reflow(&worker.db)?;
            ps_importer::upgrade_epub_prioritized(&worker, book_id, &mut file, None, |i| {
                upgraded(book_id, i)
            })?;
            active.1 = UpgradeOutcome::Committed;
            break;
        }
        match recv.recv()? {
            UpgradeOutcome::Committed => break,
            UpgradeOutcome::Skipped => continue,
            UpgradeOutcome::Failed => bail!("background EPUB upgrade failed"),
        }
    }
    let notes_count: u64 = p.db.query_row(
        "SELECT count(*) FROM epub_links WHERE book_id=? AND channel='annotation'",
        [book_id],
        |r| r.get(0),
    )?;
    let glyphs_count: u64 = p
        .db
        .query_row(
            "SELECT count(*) FROM spine_image_slots x JOIN spine_items s ON s.id=x.spine_id WHERE s.book_id=? AND x.kind IN ('glyph','inline')",
            [book_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if let Some(old) = c.sessions.remove(&format!("chapters:{book_id}")) {
        c.host.close(&old);
    }
    if let Some(old) = c.sessions.remove(&format!("gallery:{book_id}")) {
        c.host.close(&old);
    }
    c.release_book_windows(book_id);
    Ok(json!({
        "bookId": book_id,
        "upgraded": true,
        "notesCount": notes_count,
        "glyphsCount": glyphs_count
    }))
}

const GALLERY_SQL: &str = "SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),i.ordinal,i.href,i.width,i.height,x.kind,x.alt,x.paragraph_index,0,s.id
         FROM spine_items s JOIN spine_images i ON i.spine_id=s.id JOIN spine_image_slots x ON x.spine_id=i.spine_id AND x.image_ordinal=i.ordinal
         WHERE s.book_id=?1 AND ?2 AND x.kind IN ('illustration','fixed-page')
         UNION ALL
         SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),0,s.href,s.width,s.height,'fixed-page','',0,0,s.id
         FROM spine_items s WHERE s.book_id=?1 AND s.kind='comic_page' AND s.asset_id IS NULL AND ?2
         UNION ALL
         SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),coalesce(CAST(a.origin AS INTEGER),0),a.relative_path,a.width,a.height,'illustration','',NULL,1,s.id
         FROM assets a JOIN spine_items s ON s.book_id=a.book_id AND (s.id=a.canonical_chapter_slug OR s.asset_id=a.id)
         WHERE a.book_id=?1 AND a.kind='illustration' AND a.state='ready'
          AND NOT EXISTS(SELECT 1 FROM spine_image_slots x WHERE x.spine_id=s.id
            AND x.image_ordinal=coalesce(CAST(a.origin AS INTEGER),0)
            AND x.kind NOT IN ('illustration','fixed-page'))
         ORDER BY 1,10,4";

pub(crate) fn list_book_images(c: &mut Client, book_id: &str) -> Result<V> {
    let p = c.part(book_id)?;
    let mut items = Vec::new();
    let mut pages = HashMap::<String, Loader>::new();
    let reference: String = p.db.query_row(
        "SELECT coalesce(remote_ref,id) FROM local_books WHERE id=? AND availability='ready'",
        [book_id],
        |r| r.get(0),
    )?;
    let mut stmt = p.db.prepare(GALLERY_SQL)?;
    let mut rows = stmt.query(params![book_id, p.scope == "device"])?;
    let mut source = None;
    let mut legacy = HashMap::new();
    let mut unavailable = false;
    let mut occurrences = HashMap::new();
    #[cfg(target_os = "android")]
    let app = crate::library_ops::READER_APP
        .get()
        .context("reader unavailable")?;
    while let Some(row) = rows.next()? {
        let chapter_index: usize = row.get(0)?;
        let chapter_key: String = row.get(1)?;
        let chapter_title: String = row.get(2)?;
        let image_ordinal: usize = row.get(3)?;
        let name: String = row.get(4)?;
        // Save runs in a different maintenance client. A numeric list position
        // can refer to another file after inline glyphs disappear from the list.
        let hash = Sha256::digest(format!("{chapter_index}:{image_ordinal}:{name}"));
        let asset_id = u64::from_be_bytes(hash[..8].try_into()?);
        let occurrence = occurrences.entry(asset_id).or_insert(0usize);
        let key = format!("gallery_{asset_id:020}{occurrence}");
        *occurrence += 1;
        let asset: bool = row.get(10)?;
        let loader = if asset {
            let Ok(loader) = account_image(p, &name) else {
                unavailable = true;
                continue;
            };
            loader
        } else {
            ensure!(p.scope == "device");
            let archive = source.get_or_insert_with(|| {
                zip_cache::Archive::for_book(
                    p,
                    book_id,
                    #[cfg(target_os = "android")]
                    app,
                )
            });
            let Ok(archive) = archive else {
                unavailable = true;
                continue;
            };
            archive.loader(name)
        };
        let paragraph = if let Some(position) = row.get::<_, Option<usize>>(9)? {
            position
        } else {
            let spine: String = row.get(11)?;
            if let std::collections::hash_map::Entry::Vacant(entry) = legacy.entry(chapter_index) {
                let chapter = ps_db::content::read_chapter_content(&p.db, &spine)?;
                let mut positions = HashMap::new();
                for (i, (_, n)) in
                    ps_reader_host::illustrated_lines(chapter.html.as_deref().unwrap_or_default())
                        .into_iter()
                        .enumerate()
                {
                    if let Some(n) = n {
                        positions.entry(n).or_insert(i);
                    }
                }
                if positions.is_empty() {
                    positions.extend(
                        chapter
                            .paragraphs
                            .iter()
                            .enumerate()
                            .filter(|(_, s)| s.is_empty())
                            .map(|(i, _)| i)
                            .enumerate(),
                    );
                }
                entry.insert(positions);
            }
            legacy[&chapter_index]
                .get(&image_ordinal)
                .copied()
                .unwrap_or(0)
        };
        pages.insert(key.clone(), loader);
        items.push(json!({
            "id": key,
            "chapterIndex": chapter_index,
            "chapterKey": chapter_key,
            "chapterTitle": chapter_title,
            "imageOrdinal": image_ordinal,
            "width": row.get::<_, Option<u32>>(5)?,
            "height": row.get::<_, Option<u32>>(6)?,
            "kind": row.get::<_, String>(7)?,
            "alt": row.get::<_, String>(8)?,
            "paragraphIndex":paragraph,
            "url": key
        }));
    }
    drop(rows);
    drop(stmt);
    ensure!(
        !items.is_empty() || !unavailable,
        "image source unavailable"
    );
    if !items.is_empty() {
        let token = c.host.open_pages(&reference, pages)?;
        if let Err(e) = c.part(book_id) {
            c.host.close(&token);
            return Err(e);
        }
        for item in &mut items {
            item["url"] = json!(url(&token, item["url"].as_str().unwrap()));
        }
        if let Some(old) = c.sessions.insert(format!("gallery:{book_id}"), token) {
            c.host.close(&old);
        }
    }
    Ok(V::Array(items))
}

pub(crate) fn read_book_image(
    c: &mut Client,
    book_id: &str,
    image_id: &str,
) -> Result<(String, Vec<u8>)> {
    // Strictly accept only gallery_<digits> identifiers bound to this book's gallery session.
    let suffix = image_id
        .strip_prefix("gallery_")
        .context("invalid_image_id")?;
    ensure!(
        !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()),
        "invalid_image_id"
    );
    let _ = c.part(book_id)?;
    let (token, ephemeral) = if let Some(existing) = c.sessions.get(&format!("gallery:{book_id}"))
        && c.host.has_session(existing)
    {
        (existing.clone(), false)
    } else {
        let _ = list_book_images(c, book_id)?;
        let tok = c
            .sessions
            .remove(&format!("gallery:{book_id}"))
            .context("image_not_found")?;
        (tok, true)
    };
    struct Cleanup<'a>(&'a ps_reader_host::ReaderHost, Option<String>);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            if let Some(tok) = self.1.take() {
                self.0.close(&tok);
            }
        }
    }
    let _guard = Cleanup(&c.host, ephemeral.then_some(token.clone()));
    let resource_url = url(&token, image_id);
    let response = c.host.handle(&resource_url).context("image_not_found")?;
    let _ = c.part(book_id)?;
    let mime = ps_reader_host::image_mime(&response.body.bytes).context("unsupported_image")?;
    ensure!(
        matches!(
            mime,
            "image/png" | "image/jpeg" | "image/webp" | "image/gif"
        ),
        "unsupported_image"
    );
    Ok((mime.to_owned(), response.body.bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn chapter() -> (V, HashMap<String, Loader>) {
        let mut pages = HashMap::<String, Loader>::new();
        pages.insert("image0_1".into(), Box::new(|| bail!("unavailable")));
        (json!({"paragraphs":[{"text":"𠮷e\u{301}乙"}]}), pages)
    }

    fn slot(kind: &str, offset: V) -> V {
        json!({"ordinal":1,"occurrence":7,"paragraph":0,"kind":kind,
               "offsetUtf16":offset,"width":12,"height":20})
    }

    #[test]
    fn null_note_icon_and_invalid_inline_offsets_stay_compact() -> Result<()> {
        for kind in ["note-icon", "inline", "glyph", "formula", "unknown"] {
            for offset in [V::Null, json!(-1), json!(1), json!(3), json!(6), json!("2")] {
                let (mut ch, mut pages) = chapter();
                attach(&mut ch, &mut pages, 0, vec![slot(kind, offset)])?;
                let para = &ch["paragraphs"][0];
                assert!(para.get("imageUrl").is_none());
                let image = &para["inlineImages"][0];
                assert_eq!(image["kind"], kind);
                assert_eq!(image["needsRepair"], true);
                assert_eq!(image["recovery"], true);
                assert!(image.get("offsetUtf16").is_none());
                assert!(image.get("maskUrl").is_none());
                assert_eq!(pages.len(), 1);
            }
        }
        Ok(())
    }

    #[test]
    fn illustration_and_fixed_page_with_null_offsets_are_figures() -> Result<()> {
        for kind in ["illustration", "fixed-page"] {
            let (mut ch, mut pages) = chapter();
            attach(&mut ch, &mut pages, 0, vec![slot(kind, V::Null)])?;
            let para = &ch["paragraphs"][0];
            assert_eq!(para["imageUrl"], "image0_1");
            assert_eq!(para["imageKind"], kind);
            assert_eq!(para["imageHeight"], 20);
            assert_eq!(para["imageOccurrence"], 7);
            assert_eq!(para["imageMetadata"]["occurrence"], 7);
            assert!(para.get("inlineImages").is_none());
        }
        Ok(())
    }

    #[test]
    fn unavailable_inline_resource_retains_marker_and_clears_legacy_block() -> Result<()> {
        let (mut ch, mut pages) = chapter();
        ch["paragraphs"][0]["imageUrl"] = json!("image0_1");
        pages.clear();
        attach(&mut ch, &mut pages, 0, vec![slot("note-icon", V::Null)])?;
        let para = &ch["paragraphs"][0];
        assert!(para.get("imageUrl").is_none());
        assert_eq!(para["inlineImages"][0]["needsRepair"], true);
        assert!(para["inlineImages"][0].get("offsetUtf16").is_none());
        Ok(())
    }

    #[test]
    fn recovery_requires_an_unambiguous_image_occurrence() -> Result<()> {
        let (mut ch, mut pages) = chapter();
        ch["paragraphs"][0]["inlineRefs"] = json!([
            {"anchor":{"type":"image","occurrence":6,"offsetUtf16":0}},
            {"anchor":{"type":"point","occurrence":7,"offsetUtf16":4}},
            {"anchor":{"type":"image","occurrence":7,"offsetUtf16":2}}
        ]);
        attach(&mut ch, &mut pages, 0, vec![slot("glyph", V::Null)])?;
        let image = &ch["paragraphs"][0]["inlineImages"][0];
        assert_eq!(image["offsetUtf16"], 2);
        assert_eq!(image["maskUrl"], "glyph_mask_0_1");
        assert!(pages["glyph_mask_0_1"]().is_err());
        assert!(pages["image0_1"]().is_err());
        ch["paragraphs"][0]["inlineRefs"]
            .as_array_mut()
            .unwrap()
            .push(json!({"anchor":{"type":"image","occurrence":7,"offsetUtf16":4}}));
        attach(&mut ch, &mut pages, 0, vec![slot("note-icon", json!(-2))])?;
        assert_eq!(ch["paragraphs"][0]["inlineImages"][1]["needsRepair"], true);
        Ok(())
    }

    // Isolate the reader queries from the installed migration version.
    fn database() -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE local_books(id,semantic_version,semantic_generation);
             CREATE TABLE publisher_books(book_id,version,manifest);
             CREATE TABLE publisher_chapters(spine_id,digest);
             CREATE TABLE spine_items(id,book_id,ordinal,stable_chapter_key,href,title,kind,
                width,height,asset_id,content_version,title_meta_json,content_digest);
             CREATE TABLE spine_images(spine_id,ordinal,href,width,height);
             CREATE TABLE spine_image_slots(spine_id,occurrence,image_ordinal,paragraph_index,
                offset_utf16,kind,alt);
             CREATE TABLE assets(book_id,origin,relative_path,width,height,canonical_chapter_slug,
                id,kind,state);
             INSERT INTO local_books VALUES('b',2,1);
             INSERT INTO publisher_books VALUES('b',1,'{\"_inline\":4}');
             INSERT INTO publisher_chapters VALUES('s','inline4:d');
             INSERT INTO spine_items VALUES('s','b',0,NULL,'a','Chapter','chapter',
                NULL,NULL,NULL,4,'{}','d');
             INSERT INTO spine_images VALUES('s',1,'a.png',12,20);
             INSERT INTO spine_image_slots VALUES('s',0,1,0,NULL,'note-icon','note');",
        )?;
        Ok(db)
    }

    #[test]
    fn gallery_excludes_note_icons_and_unclassified_images_even_with_asset_fallback() -> Result<()>
    {
        let db = database()?;
        db.execute_batch(
            "INSERT INTO spine_images VALUES('s',2,'unknown.png',10,10);
             INSERT INTO assets VALUES('b','1','a.png',12,20,'s','a','illustration','ready');
             INSERT INTO spine_image_slots VALUES
                ('s',1,1,0,1,'glyph',''),('s',2,1,0,1,'inline',''),('s',3,1,0,1,'formula','');",
        )?;
        let kinds = || -> rusqlite::Result<Vec<String>> {
            db.prepare(GALLERY_SQL)?
                .query_map(params!["b", true], |row| row.get(7))?
                .collect()
        };
        assert!(kinds()?.is_empty());
        db.execute_batch(
            "INSERT INTO spine_image_slots VALUES
                ('s',4,1,1,NULL,'illustration',''),('s',5,1,2,NULL,'fixed-page','');",
        )?;
        assert_eq!(kinds()?, ["illustration", "fixed-page"]);
        Ok(())
    }

    #[test]
    fn metadata_projection_handles_v4_and_v5() -> Result<()> {
        let db = database()?;
        let legacy = read_slots(&db, "s")?;
        assert!(legacy[0].get("classifierVersion").is_none());
        assert!(needs_upgrade(&db, "b")?);
        db.execute_batch(
            "ALTER TABLE spine_image_slots ADD COLUMN semantic TEXT DEFAULT 'note';
             ALTER TABLE spine_image_slots ADD COLUMN placement TEXT DEFAULT 'inline';
             ALTER TABLE spine_image_slots ADD COLUMN action TEXT DEFAULT 'preview';
             ALTER TABLE spine_image_slots ADD COLUMN confidence REAL DEFAULT 0.75;
             ALTER TABLE spine_image_slots ADD COLUMN size_source TEXT DEFAULT 'css';
             ALTER TABLE spine_image_slots ADD COLUMN display_width_em REAL DEFAULT 1.25;
             ALTER TABLE spine_image_slots ADD COLUMN display_height_em REAL DEFAULT 1.5;
             ALTER TABLE spine_image_slots ADD COLUMN vertical_align TEXT DEFAULT 'middle';
             ALTER TABLE spine_image_slots ADD COLUMN classifier_version INTEGER DEFAULT 1;
             ALTER TABLE spine_image_slots ADD COLUMN target_ref_id TEXT DEFAULT 'ref';
             UPDATE spine_image_slots SET offset_utf16=0;",
        )?;
        let (mut ch, mut pages) = chapter();
        attach(&mut ch, &mut pages, 0, read_slots(&db, "s")?)?;
        let image = &ch["paragraphs"][0]["inlineImages"][0];
        assert_eq!(image["offsetUtf16"], 0);
        assert_eq!(image["displayWidthEm"], 1.25);
        assert_eq!(image["displayHeightEm"], 1.5);
        assert_eq!(image["verticalAlign"], "middle");
        assert_eq!(image["occurrence"], 0);
        assert_eq!(image["targetRefId"], "ref");
        assert_eq!(image["classifierVersion"], 1);
        for &(_, field) in SLOT_METADATA {
            assert!(!image[field].is_null(), "{field}");
        }
        Ok(())
    }

    #[test]
    fn block_formula_and_missing_intrinsic_size_do_not_loop() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "ALTER TABLE spine_image_slots ADD COLUMN classifier_version INTEGER DEFAULT 1;
             ALTER TABLE spine_image_slots ADD COLUMN placement TEXT DEFAULT 'block';
             ALTER TABLE spine_image_slots ADD COLUMN size_source TEXT DEFAULT 'fallback';
             UPDATE publisher_books SET version=2;
             UPDATE spine_images SET width=NULL,height=NULL;
             UPDATE spine_image_slots SET kind='formula';",
        )?;
        assert!(!needs_upgrade(&db, "b")?);
        let (mut ch, mut pages) = chapter();
        attach(&mut ch, &mut pages, 0, read_slots(&db, "s")?)?;
        let para = &ch["paragraphs"][0];
        assert_eq!(para["imageUrl"], "image0_1");
        assert_eq!(para["imageMetadata"]["placement"], "block");
        assert_eq!(para["imageMetadata"]["sizeSource"], "fallback");
        assert_eq!(para["imageOccurrence"], 0);
        db.execute("UPDATE spine_image_slots SET placement='inline'", [])?;
        assert!(needs_upgrade(&db, "b")?);
        Ok(())
    }

    #[test]
    fn upgrade_gate_detects_v3_inline3_and_each_stale_signal() -> Result<()> {
        let db = database()?;
        db.execute_batch(
            "ALTER TABLE spine_image_slots ADD COLUMN classifier_version INTEGER DEFAULT 1;
             UPDATE spine_image_slots SET offset_utf16=0;",
        )?;
        assert!(!needs_upgrade(&db, "b")?);
        for change in [
            "UPDATE spine_items SET content_version=3",
            "UPDATE publisher_books SET manifest='{\"_inline\":3}'",
            "UPDATE publisher_books SET manifest='broken'",
            "UPDATE publisher_chapters SET digest='inline3:d'",
            "UPDATE local_books SET semantic_version=1",
            "UPDATE spine_image_slots SET classifier_version=0",
            "UPDATE spine_image_slots SET offset_utf16=NULL",
            "UPDATE spine_image_slots SET offset_utf16=-1",
            "UPDATE spine_image_slots SET offset_utf16='bad'",
        ] {
            let tx = db.unchecked_transaction()?;
            tx.execute(change, [])?;
            assert!(needs_upgrade(&tx, "b")?, "{change}");
            tx.rollback()?;
        }
        Ok(())
    }
}

#[cfg(all(test, desktop))]
fn write_gallery_fixture(path: &Path) -> Result<Vec<u8>> {
    use std::io::{Cursor, Write};
    let mut zip = zip::ZipWriter::new(File::create(path)?);
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("book.opf", options)?;
    zip.write_all(b"<package><manifest><item id='a' href='a.xhtml'/><item id='i' href='i.png' media-type='image/png'/></manifest><spine><itemref idref='a'/></spine></package>")?;
    zip.start_file("a.xhtml", options)?;
    zip.write_all(
        "<html><body><p>𠮷<img src='i.png' class='glyph'/>乙\
         <img src='i.png' class='formula' style='width:4em;height:1em;vertical-align:middle'/>丙</p>\
         <figure><img src='i.png' style='width:12em;height:9em'/></figure></body></html>"
            .as_bytes(),
    )?;
    zip.start_file("i.png", options)?;
    let mut image = image::GrayImage::from_pixel(16, 16, image::Luma([255]));
    for y in 0..16 {
        image.put_pixel(8, y, image::Luma([0]));
    }
    let mut buf = Cursor::new(Vec::new());
    image.write_to(&mut buf, image::ImageFormat::Png)?;
    zip.write_all(buf.get_ref())?;
    zip.finish()?;
    Ok(buf.into_inner())
}

#[cfg(all(test, desktop))]
#[test]
fn repeated_opens_wait_for_one_slot_upgrade_and_retire_old_index() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = test_client(root.path())?;
    let path = root.path().join("old.epub");
    write_gallery_fixture(&path)?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    let generation = |p: &Partition| {
        p.db.query_row(
            "SELECT semantic_generation FROM local_books WHERE id=?",
            [&book],
            |r| r.get::<_, i64>(0),
        )
    };
    let old = generation(&c.personal)?;
    // Only the occurrence is stale. The book-level stamp is already current.
    c.personal.db.execute(
        "UPDATE spine_image_slots SET classifier_version=0 WHERE occurrence=0",
        [],
    )?;
    c.personal.db.execute(
        "INSERT INTO epub_index_entries(book_id,generation,entry_id,chapter_index,term)
         VALUES(?,?,'old',0,'term')",
        params![book, old],
    )?;
    assert!(needs_upgrade(&c.personal.db, &book)?);
    // The worker opens its own connection, so the trigger belongs to this
    // fixture's database. Fail after the old index has been retired.
    c.personal.db.execute_batch(
        "CREATE TRIGGER reject_first_publish AFTER UPDATE OF semantic_generation ON local_books
         BEGIN SELECT RAISE(ABORT,'reject first publication'); END;",
    )?;
    let error = super::upgrade_epub(&mut c, &book).unwrap_err();
    assert!(format!("{error:#}").contains("reject first publication"));
    wait_for_upgrade(&c.personal, &book);
    assert_eq!(generation(&c.personal)?, old);
    assert!(needs_upgrade(&c.personal.db, &book)?);
    assert!(c.personal.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM epub_index_entries
                       WHERE book_id=?1 AND generation=?2 AND entry_id='old')
         AND EXISTS(SELECT 1 FROM spine_image_slots x JOIN spine_items s ON s.id=x.spine_id
                    WHERE s.book_id=?1 AND x.occurrence=0 AND x.classifier_version=0)",
        params![book, old],
        |r| r.get::<_, bool>(0),
    )?);
    c.personal
        .db
        .execute_batch("DROP TRIGGER reject_first_publish;")?;
    // Reopening retries the failed generation. Two more opens must skip it.
    for _ in 0..3 {
        let page = c.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
        wait_for_upgrade(&c.personal, &book);
        assert_eq!(generation(&c.personal)?, old + 1);
        assert!(!needs_upgrade(&c.personal.db, &book)?);
        assert_eq!(
            c.personal.db.query_row(
                "SELECT count(*) FROM epub_index_entries WHERE book_id=? AND generation<>?",
                params![book, old + 1],
                |r| r.get::<_, usize>(0),
            )?,
            0
        );
        c.release_window(&book, page["windowId"].as_str().context("window")?);
    }
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn gallery_and_mask_urls_follow_distinct_reader_sessions() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = test_client(root.path())?;
    let path = root.path().join("inline.epub");
    let png = write_gallery_fixture(&path)?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    c.personal
        .db
        .execute_batch("UPDATE spine_images SET width=NULL;DELETE FROM spine_image_slots;")?;
    // A legacy all-block layout split text at each image. Shift a bookmark,
    // progress and a quote across the supplementary character when it rejoins.
    let old: Vec<String> = ["𠮷", "", "乙", "", "丙", ""].map(String::from).into();
    let (spine, href): (String, String) = c.personal.db.query_row(
        "SELECT id,href FROM spine_items WHERE book_id=? AND ordinal=0",
        [&book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    ps_db::content::write_chapter_content(&c.personal.db, &spine, &old, None)?;
    let point = json!({"chapterIndex":0,"chapterKey":href,"paragraphIndex":2,
                       "offsetUtf16":0,"chapterTitle":"Old","excerpt":"乙"});
    positions::toggle(&c.personal, &book, &point)?;
    positions::save(&c.personal, &book, &point)?;
    let mark = json!({"chapterIndex":0,"paragraphIndex":2,"startUtf16":0,
                      "endUtf16":1,"offsetUtf16":0,"exact":"乙"});
    c.personal.db.execute(
        "INSERT INTO marks(id,book_id,kind,locator_json,quote,updated_at)
         VALUES('m',?,'highlight',?,'乙',0)",
        params![book, mark.to_string()],
    )?;
    super::upgrade_epub(&mut c, &book)?;
    let bookmarks = positions::bookmarks(&c.personal, &book)?;
    assert_eq!(bookmarks[0]["paragraphIndex"], 0);
    assert_eq!(bookmarks[0]["startUtf16"], 2);
    assert_ne!(bookmarks[0]["chapterTitle"], "Old");
    assert!(c.personal.db.query_row(
        "SELECT json_extract(current_locator,'$.offsetUtf16')=2 AND
                json_extract(furthest_locator,'$.offsetUtf16')=2 AND furthest_offset=2 AND
                (SELECT json_extract(locator_json,'$.startUtf16')=2 AND
                        json_extract(locator_json,'$.offsetUtf16')=2 AND
                        json_extract(locator_json,'$.endUtf16')=3 FROM marks WHERE id='m')
         FROM reading_progress WHERE book_id=?",
        [&book],
        |r| r.get::<_, bool>(0),
    )?);
    let page = c.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
    let para = &page["chapters"][0]["paragraphs"][0];
    assert_eq!(para["text"], "𠮷乙丙");
    assert_eq!(para["inlineImages"][1]["kind"], "formula");
    assert_eq!(para["inlineImages"][1]["offsetUtf16"], 3);
    let formula = &para["inlineImages"][1];
    assert_eq!(formula["occurrence"], 1);
    assert_eq!(formula["displayWidthEm"], 4.0);
    assert_eq!(formula["displayHeightEm"], 1.0);
    assert_eq!(formula["verticalAlign"], "middle");
    assert_eq!(formula["action"], "preview");
    let figure = &page["chapters"][0]["paragraphs"][1];
    assert!(figure["imageUrl"].is_string());
    assert_eq!(figure["imageOccurrence"], 2);
    assert_eq!(figure["imageMetadata"]["occurrence"], 2);
    assert_eq!(figure["imageMetadata"]["ordinal"], formula["ordinal"]);
    assert_eq!(figure["imageMetadata"]["displayWidthEm"], 12.0);
    assert_eq!(figure["imageMetadata"]["displayHeightEm"], 9.0);
    assert_eq!(figure["imageMetadata"]["action"], "zoom");
    let glyph = &para["inlineImages"][0];
    assert_eq!(glyph["offsetUtf16"], 2);
    let mask = glyph["maskUrl"].as_str().context("mask")?;
    assert_ne!(c.host.handle(mask)?.body.bytes, png.as_slice());
    assert_eq!(
        c.host.handle(glyph["url"].as_str().unwrap())?.body.bytes,
        png
    );
    let images = super::list_book_images(&mut c, &book)?;
    assert_eq!(images.as_array().unwrap().len(), 1);
    let original = images[0]["url"].as_str().unwrap();
    c.release_window(&book, page["windowId"].as_str().unwrap());
    assert!(c.host.handle(mask).is_err());
    assert_eq!(c.host.handle(original)?.body.bytes, png);
    c.close_book(&book);
    assert!(c.host.handle(original).is_err());
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn background_and_manual_upgrades_share_a_book_guard() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let p = Partition::open(dir.path(), "device")?;
    let mut task = Active::start(&p, "a", None).unwrap();
    let (send, receive) = mpsc::channel();
    assert!(Active::start(&p, "a", Some(send)).is_none());
    assert!(Active::start(&p, "b", None).is_some());
    assert!(matches!(receive.try_recv(), Err(mpsc::TryRecvError::Empty)));
    task.1 = UpgradeOutcome::Committed;
    drop(task);
    assert!(matches!(receive.try_recv()?, UpgradeOutcome::Committed));
    assert!(Active::start(&p, "a", None).is_some());
    Ok(())
}
