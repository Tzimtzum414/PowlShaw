use super::*;

#[derive(Clone, Copy, serde::Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Restored,
    NoStyles,
    PartialUnavailable,
    ReselectRequired,
    ParseFailed,
}
use Status::*;

pub(super) fn set_status(chapter: &mut V, status: Status) {
    chapter["publisherStatus"] = json!(status);
    if matches!(status, PartialUnavailable | ReselectRequired | ParseFailed) {
        chapter["publisherUnavailable"] = json!(true);
    }
}

fn report(p: &Partition, book: &str) -> Result<Option<Status>> {
    let raw =
        p.db.query_row(
            "SELECT CASE WHEN json_valid(manifest) THEN json_extract(manifest,'$._flow') END
         FROM publisher_books WHERE book_id=? AND version=1",
            [book],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten();
    Ok(match raw.as_deref() {
        Some("restored") => Some(Restored),
        Some("no_styles") => Some(NoStyles),
        Some("partial_unavailable") => Some(PartialUnavailable),
        _ => None,
    })
}

// Only the initial open may trigger a scan. Neighbour prefetch never retries.
pub(super) fn prepare(
    p: &Partition,
    book: &str,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<Option<Status>> {
    if p.scope != "device" {
        return Ok(None);
    }
    if let Some(cached) = report(p, book)? {
        return Ok(Some(cached));
    }
    let binding=p.db.query_row(
        "SELECT f.uri,b.storage_mode='copy' FROM local_books b LEFT JOIN file_bindings f ON f.book_id=b.id AND f.status='ready'
         WHERE b.id=? AND b.source_kind='local' AND b.status!='taken_down'
         AND b.format IN ('EPUB','FIXED_EPUB') AND b.availability='ready'",
         [book],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,bool>(1)?))).optional()?;
    if let Some((uri, copy)) = binding {
        let Some(uri) = uri else {
            return Ok(Some(ReselectRequired));
        };
        let Ok(mut file) = open_archive(
            #[cfg(target_os = "android")]
            app,
            &p.dir,
            &uri,
            copy,
        ) else {
            return Ok(Some(ReselectRequired));
        };
        if let Err(error) = ps_importer::repair_publisher_styles(p, book, &mut file) {
            return Ok(Some(
                if error.downcast_ref::<std::io::Error>().is_some_and(|e| {
                    matches!(
                        e.kind(),
                        std::io::ErrorKind::InvalidInput
                            | std::io::ErrorKind::NotFound
                            | std::io::ErrorKind::PermissionDenied
                    )
                }) {
                    ReselectRequired
                } else {
                    ParseFailed
                },
            ));
        }
        return report(p, book);
    }
    Ok(None)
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
            r#"<package><manifest><item id="a" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="plain" href="plain.xhtml" media-type="application/xhtml+xml"/><item id="f" href="font.ttf" media-type="font/ttf"/></manifest><spine><itemref idref="a"/><itemref idref="plain"/></spine></package>"#,
        ),
        (
            "plain.xhtml",
            r#"<html><body><p>Just text</p></body></html>"#,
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
    assert_eq!(missing["publisherStatus"], "reselect_required");
    assert_eq!(missing["chapters"][0]["paragraphs"][0]["text"], "Welcome");
    std::fs::rename(&moved, &original)?;
    let plain = client.load_window(&book, &json!({"mode":"open","chapterIndex":1}))?;
    assert_eq!(plain["publisherStatus"], "restored");
    assert_eq!(plain["chapters"][0]["publisherStatus"], "no_styles");
    assert!(plain["chapters"][0].get("publisherUnavailable").is_none());
    let repaired = client.load_window(&book, &request)?;
    assert_eq!(repaired["publisherStatus"], "restored");
    assert_eq!(
        repaired["windowGeneration"],
        repaired["chapters"][0]["windowGeneration"]
    );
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
    assert_ne!(next["windowGeneration"], repaired["windowGeneration"]);
    client.release_window(&book, repaired["windowId"].as_str().unwrap());
    assert!(client.host.handle(new_url).is_ok());
    for (raw, expected) in [
        (r#"{"paragraphs":{}}"#, "no_styles"),
        (r#"{"unavailable":true}"#, "partial_unavailable"),
        ("invalid", "parse_failed"),
    ] {
        client
            .personal
            .db
            .execute("UPDATE publisher_chapters SET presentation=?", [raw])?;
        let result = client.load_window(&book, &request)?;
        assert_eq!(result["chapters"][0]["publisherStatus"], expected);
        assert_eq!(
            result["chapters"][0]["publisherUnavailable"] == true,
            expected != "no_styles"
        );
    }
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
) -> Result<Status> {
    let index = chapter["index"].as_u64().context("chapter ordinal")?;
    let Some((manifest,layout))=p.db.query_row(
        "SELECT b.manifest,CASE WHEN s.kind='comic_page' THEN '{\"paragraphs\":{}}' ELSE c.presentation END FROM publisher_books b JOIN spine_items s ON s.book_id=b.book_id
         LEFT JOIN publisher_chapters c ON c.spine_id=s.id AND c.digest=s.content_digest
         WHERE b.book_id=? AND b.version=1 AND s.ordinal=?",
        params![book,index],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?))).optional()? else{
        return Ok(ReselectRequired)
    };
    let Some(layout) = layout else {
        return Ok(PartialUnavailable);
    };
    let mut manifest: V = serde_json::from_str(&manifest)?;
    let layout: V = serde_json::from_str(&layout)?;
    if layout["unavailable"] == true {
        return Ok(PartialUnavailable);
    }
    if !matches!(
        manifest
            .as_object_mut()
            .context("manifest")?
            .remove("_flow")
            .as_ref()
            .and_then(V::as_str),
        Some("restored" | "no_styles" | "partial_unavailable")
    ) {
        // Even a prefetch after a failed repair must never replay legacy boxes.
        return Ok(ReselectRequired);
    }
    if layout["paragraphs"]
        .as_object()
        .is_some_and(|obj| obj.is_empty())
        && layout["canvas"].is_null()
        && layout["fixedFlow"].is_null()
    {
        return Ok(NoStyles);
    }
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
    let mut status = if styles.len() == ids.len() {
        Restored
    } else {
        PartialUnavailable
    };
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
            status = PartialUnavailable;
            continue;
        };
        let Ok(source) = zip_cache::Archive::for_book(
            p,
            book,
            #[cfg(target_os = "android")]
            app,
        ) else {
            status = PartialUnavailable;
            continue;
        };
        let key = format!("publisher_{id}");
        pages
            .entry(key.clone())
            .or_insert_with(|| source.font(path, digest));
        keys[id] = json!(key);
    }
    chapter["publisher"] = json!({"manifest":manifest,"fonts":keys,"layout":layout});
    Ok(status)
}
