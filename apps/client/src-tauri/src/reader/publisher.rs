use super::*;

// Only the initial open may trigger a scan. Neighbour prefetch never retries.
pub(super) fn prepare(
    p: &Partition,
    book: &str,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<()> {
    if p.scope != "device" {
        return Ok(());
    }
    let binding=p.db.query_row(
        "SELECT f.uri,b.storage_mode='copy' FROM local_books b JOIN file_bindings f ON f.book_id=b.id
         WHERE b.id=? AND b.source_kind='local' AND b.status!='taken_down'
         AND b.format IN ('EPUB','FIXED_EPUB') AND b.availability='ready' AND f.status='ready'
         AND NOT EXISTS(SELECT 1 FROM publisher_books WHERE book_id=b.id AND version=1)",
         [book],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?))).optional()?;
    if let Some((uri, copy)) = binding {
        let mut file = open_archive(
            #[cfg(target_os = "android")]
            app,
            &p.dir,
            &uri,
            copy,
        )?;
        ps_importer::repair_publisher_styles(p, book, &mut file)?;
    }
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn scoped_font_survives_repair_but_not_release_or_revocation() -> Result<()> {
    use std::io::Write;
    use zip::{ZipWriter, write::SimpleFileOptions};
    let root = tempfile::tempdir()?;
    let personal = Partition::open(&root.path().join("personal"), "device")?;
    crate::commands::prepare(&personal)?;
    let mut client = Client {
        root: root.path().to_owned(),
        personal,
        account: None,
        vault: ps_keystore::native::SystemStore,
        host: Default::default(),
        sessions: Default::default(),
        reconciler: Default::default(),
        epoch: Default::default(),
        verified: false,
    };
    let original = root.path().join("letters.epub");
    let mut z = ZipWriter::new(File::create(&original)?);
    let options = SimpleFileOptions::default();
    for (key, data) in [
        ("mimetype", "application/epub+zip"),
        (
            "book.opf",
            r#"<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="f" href="font.ttf" media-type="font/ttf"/></manifest><spine><itemref idref="a"/></spine></package>"#,
        ),
        (
            "chapter.xhtml",
            r#"<html><head><style>@font-face{font-family:original;src:url(font.ttf)}p{font-family:original,monospace}</style></head><body><p>Welcome</p></body></html>"#,
        ),
    ] {
        z.start_file(key, options)?;
        z.write_all(data.as_bytes())?
    }
    let bytes = std::fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../web/assets/fonts-source/JetBrainsMono-Variable.ttf"),
    )?;
    z.start_file("font.ttf", options)?;
    z.write_all(&bytes)?;
    z.finish()?;
    let book = ps_importer::import(&mut client.personal, &original, ps_importer::Mode::Link)?;
    client.personal.db.execute_batch(
        "DELETE FROM publisher_books;DELETE FROM publisher_fonts;DELETE FROM publisher_chapters;",
    )?;
    let request = json!({"mode":"open","chapterIndex":0});
    let moved = root.path().join("moved.epub");
    std::fs::rename(&original, &moved)?;
    let missing = client.load_window(&book, &request)?;
    assert_eq!(missing["chapters"][0]["publisherUnavailable"], true);
    assert_eq!(missing["chapters"][0]["paragraphs"][0]["text"], "Welcome");
    std::fs::rename(&moved, &original)?;
    let repaired = client.load_window(&book, &request)?;
    let data = &repaired["chapters"][0]["publisher"];
    assert!(!data.to_string().contains("font.ttf"));
    let url = data["fonts"]["f0"].as_str().context("no session URL")?;
    let response = client.host.handle(url)?;
    assert_eq!(response.body.bytes, bytes);
    assert!(response.headers.contains(&("Cache-Control", "no-store")));
    assert!(client.host.handle(&url.replace("_f0", "_f1")).is_err());
    client.release_window(&book, repaired["windowId"].as_str().unwrap());
    assert!(client.host.handle(url).is_err());
    let next = client.load_window(&book, &request)?;
    let new_url = next["chapters"][0]["publisher"]["fonts"]["f0"]
        .as_str()
        .unwrap();
    assert_ne!(url, new_url);
    client.host.revoke_book_immediately(&book);
    assert!(client.host.handle(new_url).is_err());
    Ok(())
}

pub(super) fn attach(
    p: &Partition,
    book: &str,
    chapter: &mut V,
    pages: &mut HashMap<String, Loader>,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<()> {
    let index = chapter["index"].as_u64().context("chapter ordinal")?;
    let Some((manifest,layout))=p.db.query_row(
        "SELECT b.manifest,c.presentation FROM publisher_books b JOIN spine_items s ON s.book_id=b.book_id
         LEFT JOIN publisher_chapters c ON c.spine_id=s.id AND c.digest=s.content_digest
         WHERE b.book_id=? AND b.version=1 AND s.ordinal=?",
        params![book,index],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?))).optional()? else{
        chapter["publisherUnavailable"]=json!(true);
        return Ok(())
    };
    let Some(layout) = layout else { return Ok(()) };
    let mut manifest: V = serde_json::from_str(&manifest)?;
    let layout: V = serde_json::from_str(&layout)?;
    let mut ids = BTreeSet::new();
    for paragraph in layout["paragraphs"]
        .as_object()
        .context("paragraphs")?
        .values()
    {
        if let Some(id) = paragraph["styleId"].as_str() {
            ids.insert(id);
        }
        for run in paragraph["runs"].as_array().into_iter().flatten() {
            if let Some(id) = run["styleId"].as_str() {
                ids.insert(id);
            }
        }
    }
    let styles = manifest["styles"].as_object_mut().context("styles")?;
    styles.retain(|id, _| ids.contains(id.as_str()));
    let refs: BTreeSet<String> = styles
        .values()
        .filter_map(|s| s["fontRef"].as_str().map(str::to_owned))
        .collect();
    manifest["fontRefs"] = json!(refs);
    let mut keys = json!({});
    for id in refs {
        let Some((path, digest)) =
            p.db.query_row(
                "SELECT href,digest FROM publisher_fonts WHERE book_id=? AND font_ref=?",
                params![book, id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?
        else {
            continue;
        };
        let Ok(source) = zip_cache::Archive::for_book(
            p,
            book,
            #[cfg(target_os = "android")]
            app,
        ) else {
            chapter["publisherUnavailable"] = json!(true);
            continue;
        };
        let key = format!("publisher_{id}");
        pages
            .entry(key.clone())
            .or_insert_with(|| source.font(path, digest));
        keys[id] = json!(key);
    }
    chapter["publisher"] = json!({"manifest":manifest,"fonts":keys,"layout":layout});
    Ok(())
}
