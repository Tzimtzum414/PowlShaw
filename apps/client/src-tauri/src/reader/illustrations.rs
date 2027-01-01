use super::*;
use std::sync::LazyLock;
use std::sync::mpsc;

pub(super) fn slots(p: &Partition, spine: &str) -> Result<Vec<V>> {
    let mut stmt=p.db.prepare_cached("SELECT occurrence,image_ordinal,paragraph_index,offset_utf16,kind,alt,width,height
 FROM spine_image_slots x JOIN spine_images i ON i.spine_id=x.spine_id AND i.ordinal=x.image_ordinal WHERE x.spine_id=? ORDER BY occurrence")?;
    Ok(stmt.query_map([spine],|r|Ok(json!({"occurrence":r.get::<_,usize>(0)?,"ordinal":r.get::<_,usize>(1)?,"paragraph":r.get::<_,usize>(2)?,"offsetUtf16":r.get::<_,Option<usize>>(3)?,"kind":r.get::<_,String>(4)?,"alt":r.get::<_,String>(5)?,"width":r.get::<_,Option<u32>>(6)?,"height":r.get::<_,Option<u32>>(7)?})))?.collect::<rusqlite::Result<_>>()?)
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
        if !pages.contains_key(&key) {
            continue;
        }
        let Some(para) =
            ch["paragraphs"].get_mut(slot["paragraph"].as_u64().context("paragraph")? as usize)
        else {
            continue;
        };
        if slot["offsetUtf16"].is_null() {
            para["imageUrl"] = json!(key);
            para["imageKind"] = slot["kind"].take();
            para["imageWidth"] = slot["width"].take();
            para["imageHeight"] = slot["height"].take();
        } else {
            if slot["kind"] == "glyph" {
                let mask = format!("glyph_mask_{index}_{n}");
                if !pages.contains_key(&mask)
                    && let Some(loader) = pages.remove(&key)
                {
                    let shared = Arc::new(loader);
                    let original = shared.clone();
                    let mask_cache = Arc::new(std::sync::OnceLock::<Vec<u8>>::new());
                    pages.insert(key.clone(), Box::new(move || original()));
                    pages.insert(
                        mask.clone(),
                        Box::new(move || {
                            if let Some(bytes) = mask_cache.get() {
                                return Ok(Resource {
                                    mime: "image/png".into(),
                                    bytes: bytes.clone(),
                                });
                            }
                            let bytes = ps_importer::glyph_mask(&shared()?.bytes)?;
                            let _ = mask_cache.set(bytes.clone());
                            Ok(Resource {
                                mime: "image/png".into(),
                                bytes,
                            })
                        }),
                    );
                }
                slot["maskUrl"] = json!(mask);
            }
            slot["url"] = json!(key);
            if !para["inlineImages"].is_array() {
                para["inlineImages"] = json!([]);
            }
            para["inlineImages"].as_array_mut().unwrap().push(slot);
        }
    }
    Ok(())
}
fn binding(p: &Partition, book: &str) -> Result<(String, bool)> {
    ensure!(p.scope == "device");
    Ok(p.db.query_row("SELECT uri,storage_mode='copy' FROM file_bindings f JOIN local_books b ON b.id=f.book_id WHERE b.id=? AND b.format IN ('EPUB','FIXED_EPUB') AND b.status!='taken_down' AND b.availability='ready' AND f.status='ready' AND f.fingerprint=b.stable_identity",[book],|r|Ok((r.get(0)?,r.get(1)?)))?)
}
type UpgradeKey = (PathBuf, String);
type Waiter = mpsc::Sender<bool>;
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

struct Active(UpgradeKey, bool);
impl Active {
    fn start(p: &Partition, book: &str, wait: Option<Waiter>) -> Option<Self> {
        let key = (p.dir.clone(), book.to_owned());
        let mut active = ACTIVE.lock().unwrap();
        if let Some(listeners) = active.get_mut(&key) {
            listeners.extend(wait);
            return None;
        }
        active.insert(key.clone(), Vec::new());
        Some(Self(key, false))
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
            active.1 = run_upgrade(
                dir,
                book,
                chapter,
                #[cfg(target_os = "android")]
                &app,
            )
            .is_ok();
            drop(active);
        })?;
    Ok(())
}

fn run_upgrade(
    dir: &Path,
    book: &str,
    chapter: Option<u64>,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<()> {
    let p = Partition::attach_worker(dir, "device")?;
    p.db.busy_timeout(std::time::Duration::from_millis(10))?;
    // Check the manifest only once, never parse its JSON once per spine.
    let needed:bool=p.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_books WHERE id=?1 AND (semantic_version<>1 OR semantic_generation=0)) OR NOT EXISTS(SELECT 1 FROM publisher_books WHERE book_id=?1 AND version=1
             AND CASE WHEN json_valid(manifest) THEN json_extract(manifest,'$._inline')=3 END)
         OR EXISTS(SELECT 1 FROM spine_items s WHERE book_id=?1 AND
            (content_version<3 OR title_meta_json IS NULL OR (s.kind='chapter' AND NOT EXISTS(
                SELECT 1 FROM publisher_chapters c WHERE c.spine_id=s.id AND c.digest='inline3:'||s.content_digest))
            OR EXISTS(SELECT 1 FROM spine_images i WHERE i.spine_id=s.id AND
                (i.width IS NULL OR NOT EXISTS(SELECT 1 FROM spine_image_slots x WHERE x.spine_id=i.spine_id AND x.image_ordinal=i.ordinal)
                 OR EXISTS(SELECT 1 FROM spine_image_slots x WHERE x.spine_id=i.spine_id AND x.image_ordinal=i.ordinal AND x.kind IN ('glyph','inline','formula') AND x.offset_utf16 IS NULL)))))",
        [book],|r|r.get(0))?;
    if !needed
        && publisher::prepare(&p, book)?.is_some()
        && repair_candidate(&p, book, chapter)?.is_none()
    {
        return Ok(());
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
    let result = ps_importer::upgrade_epub_prioritized(
        &p,
        book,
        &mut file,
        chapter.map(|i| i as usize),
        |i| upgraded(book, i),
    );
    if p.is_book_fts_pending(book)?
        && let Some(app) = UPGRADE_APP.get()
    {
        crate::library_ops::wake_fts_worker(app);
    }
    result
}
pub(crate) fn upgrade_epub(c: &mut Client, book_id: &str) -> Result<V> {
    let p = c.part(book_id)?;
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
        ps_importer::upgrade_epub_prioritized(p, book_id, &mut file, None, |i| {
            upgraded(book_id, i)
        })?;
        active.1 = true;
    } else {
        ensure!(recv.recv()?, "background EPUB upgrade failed");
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

pub(crate) fn list_book_images(c: &mut Client, book_id: &str) -> Result<V> {
    let p = c.part(book_id)?;
    let mut items = Vec::new();
    let mut pages = HashMap::<String, Loader>::new();
    let reference: String = p.db.query_row(
        "SELECT coalesce(remote_ref,id) FROM local_books WHERE id=? AND availability='ready'",
        [book_id],
        |r| r.get(0),
    )?;
    let mut stmt=p.db.prepare(
        "SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),i.ordinal,i.href,i.width,i.height,coalesce(x.kind,'illustration'),coalesce(x.alt,''),x.paragraph_index,0,s.id
         FROM spine_items s JOIN spine_images i ON i.spine_id=s.id LEFT JOIN spine_image_slots x ON x.spine_id=i.spine_id AND x.image_ordinal=i.ordinal
         WHERE s.book_id=?1 AND coalesce(x.kind,'illustration') IN ('illustration','fixed-page')
         UNION ALL
         SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),0,s.href,s.width,s.height,'fixed-page','',0,0,s.id
         FROM spine_items s WHERE s.book_id=?1 AND s.kind='comic_page' AND s.asset_id IS NULL AND ?2
         UNION ALL
         SELECT s.ordinal,coalesce(s.stable_chapter_key,s.href),coalesce(s.title,''),coalesce(CAST(a.origin AS INTEGER),0),a.relative_path,a.width,a.height,'illustration','',NULL,1,s.id
         FROM assets a JOIN spine_items s ON s.book_id=a.book_id AND (s.id=a.canonical_chapter_slug OR s.asset_id=a.id)
         WHERE a.book_id=?1 AND a.kind='illustration' AND a.state='ready'
         ORDER BY 1,10,4",
    )?;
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

#[cfg(all(test, desktop))]
#[test]
fn gallery_and_mask_urls_follow_distinct_reader_sessions() -> Result<()> {
    use std::io::{Cursor, Write};
    let root = tempfile::tempdir()?;
    let mut c = test_client(root.path())?;
    let path = root.path().join("inline.epub");
    let mut zip = zip::ZipWriter::new(File::create(&path)?);
    let options = zip::write::SimpleFileOptions::default();
    zip.start_file("book.opf", options)?;
    zip.write_all(b"<package><manifest><item id='a' href='a.xhtml'/><item id='i' href='i.png' media-type='image/png'/></manifest><spine><itemref idref='a'/></spine></package>")?;
    zip.start_file("a.xhtml", options)?;
    zip.write_all("<html><body><p>𠮷<img src='i.png' class='glyph'/>乙<img src='i.png' class='formula'/>丙</p><figure><img src='i.png'/></figure></body></html>".as_bytes())?;
    zip.start_file("i.png", options)?;
    let mut image = image::GrayImage::from_pixel(16, 16, image::Luma([255]));
    for y in 0..16 {
        image.put_pixel(8, y, image::Luma([0]));
    }
    let mut buf = Cursor::new(Vec::new());
    image.write_to(&mut buf, image::ImageFormat::Png)?;
    zip.write_all(buf.get_ref())?;
    zip.finish()?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    c.personal
        .db
        .execute_batch("UPDATE spine_images SET width=NULL;DELETE FROM spine_image_slots;")?;
    super::upgrade_epub(&mut c, &book)?;
    let page = c.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
    let para = &page["chapters"][0]["paragraphs"][0];
    assert_eq!(para["text"], "𠮷乙丙");
    assert_eq!(para["inlineImages"][1]["kind"], "formula");
    assert_eq!(para["inlineImages"][1]["offsetUtf16"], 3);
    let glyph = &para["inlineImages"][0];
    assert_eq!(glyph["offsetUtf16"], 2);
    let mask = glyph["maskUrl"].as_str().context("mask")?;
    assert_ne!(c.host.handle(mask)?.body.bytes, buf.get_ref().as_slice());
    assert_eq!(
        c.host.handle(glyph["url"].as_str().unwrap())?.body.bytes,
        *buf.get_ref()
    );
    let images = super::list_book_images(&mut c, &book)?;
    assert_eq!(images.as_array().unwrap().len(), 1);
    let original = images[0]["url"].as_str().unwrap();
    c.release_window(&book, page["windowId"].as_str().unwrap());
    assert!(c.host.handle(mask).is_err());
    assert_eq!(c.host.handle(original)?.body.bytes, *buf.get_ref());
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
    task.1 = true;
    drop(task);
    assert!(receive.try_recv()?);
    assert!(Active::start(&p, "a", None).is_some());
    Ok(())
}
