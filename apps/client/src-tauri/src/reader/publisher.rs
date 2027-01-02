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
    if matches!(status, ReselectRequired | ParseFailed)
        || (status == PartialUnavailable && !chapter["publisher"].is_object())
    {
        chapter["publisherUnavailable"] = json!(true);
    }
}

fn report(p: &Partition, book: &str) -> Result<Option<Status>> {
    let raw =
        p.db.query_row(
            "SELECT CASE WHEN json_valid(manifest) THEN CASE WHEN json_extract(manifest,'$._inline') IN (4,?2)
                AND json_extract(manifest,'$.version') IN (1,2)
                THEN json_extract(manifest,'$._flow') END END
         FROM publisher_books WHERE book_id=?1 AND version IN (1,2)",
            params![book, ps_importer::EPUB_CONTENT_VERSION],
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

// Missing presentations are rebuilt by the same worker as image slots.
pub(super) fn prepare(p: &Partition, book: &str) -> Result<Option<Status>> {
    if p.scope != "device" {
        return Ok(None);
    }
    report(p, book)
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
            r#"<html><head><style>@font-face{font-family:original;src:url(font.ttf)}blockquote{font-family:original,monospace} p{font-family:serif}</style></head><body><blockquote><p>Welcome</p></blockquote></body></html>"#,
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
    illustrations::wait_for_upgrade(&client.personal, &book);
    std::fs::rename(&moved, &original)?;
    client.load_window(&book, &request)?;
    illustrations::wait_for_upgrade(&client.personal, &book);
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
    let group_id = data["layout"]["groups"][0]["styleId"].as_str().unwrap();
    assert_eq!(data["manifest"]["styles"][group_id]["fontRef"], "f0");
    assert!(!data.to_string().contains("font.ttf"));
    assert!(data["manifest"]["fontDescriptors"]["f0"].is_object());
    assert!(data.get("fontDescriptors").is_none());
    for field in ["_classifier", "_inline", "_flow"] {
        assert!(data["manifest"].get(field).is_none());
    }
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
    client.personal.db.execute(
        "UPDATE publisher_fonts SET digest='invalid' WHERE book_id=? AND font_ref='f0'",
        [&book],
    )?;
    let degraded = client.load_window(&book, &request)?;
    let chapter = &degraded["chapters"][0];
    assert_eq!(chapter["publisherStatus"], "partial_unavailable");
    assert_ne!(chapter["publisherUnavailable"], true);
    assert_eq!(chapter["publisher"]["fonts"], json!({}));
    let retained = &chapter["publisher"]["manifest"]["styles"][group_id];
    assert!(retained.is_object());
    assert!(retained.get("fontRef").is_none());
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

fn valid_font_ref(id: &str) -> bool {
    let Some(n) = id.strip_prefix('f') else {
        return false;
    };
    (1..=3).contains(&n.len())
        && (n == "0" || !n.starts_with('0'))
        && n.bytes().all(|c| c.is_ascii_digit())
        && n.parse::<u8>().is_ok_and(|i| i < 128)
}

fn face_weight(value: &V) -> Option<V> {
    if let Some(weight) = value.as_u64() {
        return (1..=1000).contains(&weight).then(|| json!(weight));
    }
    let mut parts = value.as_str()?.split_ascii_whitespace();
    let parse = |s: &str| {
        if s.len() > 4 || s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u16>().ok().filter(|n| (1..=1000).contains(n))
    };
    let lo = parse(parts.next()?)?;
    let Some(end) = parts.next() else {
        return Some(json!(lo.to_string()));
    };
    let hi = parse(end)?;
    (lo <= hi && parts.next().is_none()).then(|| json!(format!("{lo} {hi}")))
}

// Only expose face attributes. The archive path and original family stay local.
fn descriptor(face: &V, style: &V) -> V {
    let weight = [&face["weight"], &face["fontWeight"], &style["fontWeight"]]
        .into_iter()
        .find_map(face_weight)
        .unwrap_or(json!(400));
    let slant = [&face["style"], &face["fontStyle"], &style["fontStyle"]]
        .into_iter()
        .filter_map(V::as_str)
        .find(|s| matches!(*s, "normal" | "italic" | "oblique"))
        .unwrap_or("normal");
    let mut out = json!({"weight":weight, "style":slant});
    // Retain the importer's bounded stretch and Unicode coverage, never a source.
    if let Some(s) = face["stretch"].as_str().filter(|s| {
        matches!(
            *s,
            "normal"
                | "condensed"
                | "expanded"
                | "ultra-condensed"
                | "extra-condensed"
                | "semi-condensed"
                | "semi-expanded"
                | "extra-expanded"
                | "ultra-expanded"
        ) || (s.len() <= 64
            && s.ends_with('%')
            && !s.contains("..")
            && s.bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'%' | b'.' | b' ')))
    }) {
        out["stretch"] = json!(s);
    }
    if let Some(s) = face["unicodeRange"].as_str().filter(|s| {
        s.len() <= 4096
            && s.bytes().all(|b| {
                b.is_ascii_hexdigit() || matches!(b, b'u' | b'U' | b'+' | b'-' | b'?' | b',' | b' ')
            })
    }) {
        out["unicodeRange"] = json!(s);
    }
    out
}

fn mount_fonts(
    manifest: &mut V,
    mut mount: impl FnMut(&str, &str) -> Result<()>,
) -> Result<(V, Status)> {
    let faces = manifest
        .as_object_mut()
        .context("manifest")?
        .remove("fontDescriptors")
        .unwrap_or(V::Null);
    let mut keys = json!({});
    let mut descriptors = json!({});
    let mut attempted = BTreeSet::new();
    let mut status = Restored;
    for style in manifest["styles"]
        .as_object_mut()
        .context("styles")?
        .values_mut()
    {
        let Some(value) = style.get("fontRef") else {
            continue;
        };
        if let Some(id) = value.as_str().filter(|id| valid_font_ref(id)) {
            if attempted.insert(id.to_owned()) {
                let key = format!("publisher_{id}");
                if mount(id, &key).is_ok() {
                    keys[id] = json!(key);
                    descriptors[id] = descriptor(&faces[id], style);
                }
            }
            if keys.get(id).is_some() {
                continue;
            }
        }
        // Keep fallbackFamily, semantic roles, boxes and every other usable style.
        style.as_object_mut().context("style")?.remove("fontRef");
        status = PartialUnavailable;
    }
    attempted.retain(|id| keys.get(id.as_str()).is_some());
    manifest["fontRefs"] = json!(attempted);
    manifest["fontDescriptors"] = descriptors;
    Ok((keys, status))
}

// Inline slots already carry occurrence in illustrations::attach. Block
// images also need it, including when one image asset appears several times.
fn bind_block_images(db: &rusqlite::Connection, spine: &str, chapter: &mut V) -> Result<()> {
    let mut query = db.prepare_cached(
        "SELECT paragraph_index,occurrence FROM spine_image_slots
         WHERE spine_id=? AND offset_utf16 IS NULL ORDER BY occurrence",
    )?;
    let mut rows = query.query([spine])?;
    while let Some(row) = rows.next()? {
        let (Ok(index), Ok(occurrence)) = (row.get::<_, usize>(0), row.get::<_, usize>(1)) else {
            continue;
        };
        if let Some(para) = chapter["paragraphs"].get_mut(index) {
            para["imageOccurrence"] = json!(occurrence);
        }
    }
    Ok(())
}

const PRESENTATION: &str =
    "SELECT b.manifest, s.id, CASE WHEN s.kind='comic_page' THEN '{\"paragraphs\":{}}'
         ELSE c.presentation END
     FROM publisher_books b JOIN spine_items s ON s.book_id=b.book_id
     LEFT JOIN publisher_chapters c ON c.spine_id=s.id
         AND c.digest='inline'||s.content_version||':'||s.content_digest
     WHERE b.book_id=? AND b.version IN (1,2) AND s.ordinal=?";

pub(super) fn attach(
    p: &Partition,
    book: &str,
    chapter: &mut V,
    pages: &mut HashMap<String, Loader>,
    #[cfg(target_os = "android")] app: &AppHandle,
) -> Result<Status> {
    let index = chapter["index"].as_u64().context("chapter ordinal")?;
    let Some((manifest, spine, layout)) =
        p.db.query_row(PRESENTATION, params![book, index], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .optional()?
    else {
        return Ok(ReselectRequired);
    };
    bind_block_images(&p.db, &spine, chapter)?;
    let Some(layout) = layout else {
        return Ok(PartialUnavailable);
    };
    let manifest: V = serde_json::from_str(&manifest)?;
    // A valid legacy layout is usable only with its own chapter generation.
    if manifest["_inline"] != chapter["contentVersion"] {
        return Ok(PartialUnavailable);
    }
    let layout: V = serde_json::from_str(&layout)?;
    let archive = std::cell::OnceCell::new();
    project_chapter(chapter, manifest, layout, |id, key| {
        if pages.contains_key(key) {
            return Ok(());
        }
        let (path, digest): (String, String) =
            p.db.prepare_cached(
                "SELECT href,digest FROM publisher_fonts WHERE book_id=? AND font_ref=?",
            )?
            .query_row(params![book, id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        ensure!(
            !path.is_empty() && digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid embedded font"
        );
        let source = archive
            .get_or_init(|| {
                zip_cache::Archive::for_book(
                    p,
                    book,
                    #[cfg(target_os = "android")]
                    app,
                )
                .ok()
            })
            .as_ref()
            .context("publisher archive")?;
        // The loader verifies the ZIP entry, digest and font on demand.
        // A later read failure only affects this window's URL for this face.
        pages.insert(key.to_owned(), source.font(path, digest));
        Ok(())
    })
}

// Project cached importer objects at the IPC boundary. Never forward archive
// metadata or arbitrary nested objects as reader style/layout properties.
fn keep_fields(value: &mut V, fields: &str) {
    if !value.is_object() {
        *value = V::Null;
        return;
    }
    if let Some(obj) = value.as_object_mut() {
        obj.retain(|name, field| {
            fields
                .split_ascii_whitespace()
                .any(|key| key == name.as_str())
                && match field {
                    // mount_fonts validates every fontRef and reports unavailable faces.
                    V::String(s) => {
                        name == "fontRef"
                            || (!s.is_empty()
                                && s.len() <= 64
                                && s.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
                    }
                    V::Array(_) => {
                        matches!(name.as_str(), "groups" | "containers" | "runs" | "breaks")
                    }
                    V::Object(_) => matches!(
                        name.as_str(),
                        "paragraphs"
                            | "canvas"
                            | "fixedFlow"
                            | "box"
                            | "blockSpacing"
                            | "borderTop"
                            | "borderRight"
                            | "borderBottom"
                            | "borderLeft"
                    ),
                    _ => true,
                }
        });
    }
}

fn public_layout(layout: &mut V) -> Result<()> {
    keep_fields(
        layout,
        "presentation documentRole paragraphs groups canvas fixedFlow",
    );
    const BOX: &str = "x y width height";
    if let Some(canvas) = layout.get_mut("canvas") {
        keep_fields(canvas, "width height");
    }
    if let Some(flow) = layout.get_mut("fixedFlow") {
        keep_fields(flow, "canvas containers");
        if let Some(canvas) = flow.get_mut("canvas") {
            keep_fields(canvas, "width height");
        }
        for item in flow
            .get_mut("containers")
            .and_then(V::as_array_mut)
            .into_iter()
            .flatten()
        {
            keep_fields(item, "start endExclusive box");
            if let Some(b) = item.get_mut("box") {
                keep_fields(b, BOX);
            }
        }
    }
    if let Some(groups) = layout.get_mut("groups").and_then(V::as_array_mut) {
        for group in groups {
            keep_fields(group, "id kind start endExclusive parentId styleId ordered");
        }
    }
    let rows = layout["paragraphs"].as_object_mut().context("paragraphs")?;
    rows.retain(|id, _| (1..=5).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()));
    for row in rows.values_mut() {
        keep_fields(row, "styleId role headingLevel groupId runs breaks box");
        if let Some(breaks) = row.get_mut("breaks").and_then(V::as_array_mut) {
            breaks.retain(V::is_u64);
        }
        if let Some(b) = row.get_mut("box") {
            keep_fields(b, BOX);
        }
        if let Some(runs) = row.get_mut("runs").and_then(V::as_array_mut) {
            for run in runs {
                keep_fields(run, "start end styleId semantic");
            }
        }
    }
    Ok(())
}

fn project_chapter(
    chapter: &mut V,
    mut manifest: V,
    mut layout: V,
    mount: impl FnMut(&str, &str) -> Result<()>,
) -> Result<Status> {
    let fields = manifest.as_object_mut().context("manifest")?;
    if !matches!(
        fields.remove("_inline").and_then(|v| v.as_i64()),
        Some(4 | ps_importer::EPUB_CONTENT_VERSION)
    ) || !matches!(fields.get("version").and_then(V::as_u64), Some(1 | 2))
    {
        return Ok(ReselectRequired);
    }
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
        && layout["groups"].as_array().is_none_or(Vec::is_empty)
        && layout["canvas"].is_null()
        && layout["fixedFlow"].is_null()
    {
        return Ok(NoStyles);
    }
    public_layout(&mut layout)?;
    let mut ids = BTreeSet::new();
    for group in layout["groups"].as_array().into_iter().flatten() {
        if let Some(id) = group["styleId"].as_str() {
            ids.insert(id);
        }
    }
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
    let missing_styles = styles.len() != ids.len();
    for style in styles.values_mut() {
        keep_fields(
            style,
            "fontRef fallbackFamily fontWeight fontStyle fontVariantCaps
            backgroundColor dropCapLines dropCapChars relativeFontSize relativeLineHeight
            letterSpacing wordSpacing textAlign textIndent textIndentPercent textDecoration
            verticalAlign imageDisplay imageWidthEm imageHeightEm imageMaxHeightEm
            imageVerticalAlign blockSpacing marginLeft marginRight marginLeftPercent
            marginRightPercent paddingTop paddingBottom paddingLeft paddingRight borderTop
            borderRight borderBottom borderLeft borderRadius listStyleType breakBefore
            breakAfter breakInside writingMode textOrientation ruby whiteSpace emphasis
            headingLevel listDepth listOrdinal tableRow tableCol tableHeader semanticRole",
        );
        for side in ["borderTop", "borderRight", "borderBottom", "borderLeft"] {
            if let Some(edge) = style.get_mut(side) {
                keep_fields(edge, "width style");
            }
        }
        if let Some(spacing) = style.get_mut("blockSpacing") {
            keep_fields(spacing, "before after");
        }
    }
    let (keys, status) = mount_fonts(&mut manifest, mount)?;
    manifest
        .as_object_mut()
        .context("manifest")?
        .retain(|key, _| {
            matches!(
                key.as_str(),
                "version" | "styles" | "fontRefs" | "fontDescriptors"
            )
        });
    chapter["publisher"] = json!({
        "manifest":manifest, "fonts":keys, "layout":layout
    });
    Ok(if missing_styles {
        PartialUnavailable
    } else {
        status
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shared with client-v391-publisher.test.ts before reader.rs binds the window URL.
    const PROJECTED_CHAPTER: &str = r#"{
        "publisher":{
            "manifest":{"version":2,"fontRefs":["f0"],
                "fontDescriptors":{"f0":{"weight":"250 900","style":"oblique"}},
                "styles":{"s":{"fontRef":"f0","fallbackFamily":"serif","relativeFontSize":1.2}}
            },
            "fonts":{"f0":"publisher_f0"},
            "layout":{"presentation":"reflowable","paragraphs":{"0":{"styleId":"s"}}}
        }
    }"#;

    #[test]
    fn upgraded_chapter_matches_reader_fixture() -> Result<()> {
        let mut chapter = json!({});
        let status = project_chapter(
            &mut chapter,
            json!({
                "version":2,"_inline":4,"_flow":"restored","_classifier":1,"href":"book/file",
                "fontRefs":["f0","f1"],
                "fontDescriptors":{
                    "f0":{"weight":"250 900","style":"oblique","href":"book/face.ttf"},
                    "f1":{"weight":300}
                },
                "styles":{
                    "s":{"fontRef":"f0","fallbackFamily":"serif","relativeFontSize":1.2,"src":"book/file"},
                    "unused":{"fontRef":"f1"}
                }
            }),
            json!({"presentation":"reflowable","path":"book/file","paragraphs":{
                "0":{"styleId":"s","href":"book/file"}
            }}),
            |id, _| {
                assert_eq!(id, "f0");
                Ok(())
            },
        )?;
        assert_eq!(status, Restored);
        assert_eq!(chapter, serde_json::from_str::<V>(PROJECTED_CHAPTER)?);
        Ok(())
    }

    #[test]
    fn face_weights_are_bounded_and_ordered() {
        for bad in [
            "0",
            "1001",
            "-1",
            "900 300",
            "1 2 3",
            "300px",
            "book/face.ttf",
        ] {
            assert!(face_weight(&json!(bad)).is_none());
        }
        assert_eq!(face_weight(&json!("1 1000")), Some(json!("1 1000")));
        assert_eq!(face_weight(&json!(650)), Some(json!(650)));
        assert_eq!(face_weight(&json!(1.5)), None);
    }

    #[test]
    fn mounts_all_128_faces_once_and_limits_descriptors_to_public_fields() -> Result<()> {
        let mut manifest = json!({
            "styles":{"duplicate":{"fontRef":"f0"}},
            "fontDescriptors":{"f127":{"weight":600,"style":"italic","href":"internal"}}
        });
        for i in 0..128 {
            manifest["styles"][format!("s{i}")] = json!({"fontRef":format!("f{i}")});
        }
        let mut mounted = BTreeSet::new();
        let (keys, status) = mount_fonts(&mut manifest, |id, key| {
            assert_eq!(key, format!("publisher_{id}"));
            assert!(mounted.insert(id.to_owned()));
            Ok(())
        })?;
        assert_eq!(status, Restored);
        assert_eq!(mounted.len(), 128);
        assert_eq!(manifest["fontRefs"].as_array().unwrap().len(), 128);
        assert_eq!(keys["f127"], "publisher_f127");
        let faces = &manifest["fontDescriptors"];
        assert_eq!(faces["f127"], json!({"weight":600,"style":"italic"}));
        assert_eq!(faces["f0"], json!({"weight":400,"style":"normal"}));
        for bad in ["f128", "f00", "f+1", "f-1", "f", "f1/2", "F1"] {
            assert!(!valid_font_ref(bad));
        }
        Ok(())
    }

    #[test]
    fn missing_face_preserves_fallback_and_other_styles() -> Result<()> {
        let mut manifest = json!({"styles":{
            "a":{"fontRef":"f1","fallbackFamily":"serif","semanticRole":"quote"},
            "b":{"fontRef":"f1","textIndent":2},
            "c":{"fontRef":"f127","fontWeight":500,"fontStyle":"italic"},
            "d":{"fontRef":"f128","wordSpacing":0.2},
            "e":{"fontRef":"book/face.ttf","fallbackFamily":"kaiti"}
        }});
        let mut calls = 0;
        let (keys, status) = mount_fonts(&mut manifest, |id, _| {
            calls += 1;
            ensure!(id == "f127", "missing");
            Ok(())
        })?;
        assert_eq!(calls, 2);
        assert_eq!(status, PartialUnavailable);
        assert_eq!(keys, json!({"f127":"publisher_f127"}));
        assert_eq!(
            manifest["fontDescriptors"],
            json!({"f127":{"weight":500,"style":"italic"}})
        );
        assert_eq!(manifest["fontRefs"], json!(["f127"]));
        let styles = &manifest["styles"];
        assert_eq!(
            styles["a"],
            json!({"fallbackFamily":"serif","semanticRole":"quote"})
        );
        assert_eq!(styles["b"], json!({"textIndent":2}));
        assert_eq!(styles["c"]["fontRef"], "f127");
        assert_eq!(styles["d"], json!({"wordSpacing":0.2}));
        assert_eq!(styles["e"], json!({"fallbackFamily":"kaiti"}));
        Ok(())
    }

    #[test]
    fn cache_requires_matching_inline4_content_and_block_slots() -> Result<()> {
        let db = rusqlite::Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE publisher_books(book_id TEXT,version INTEGER,manifest TEXT);
             CREATE TABLE spine_items(id TEXT,book_id TEXT,ordinal INTEGER,kind TEXT,content_version INTEGER,content_digest TEXT);
             CREATE TABLE publisher_chapters(spine_id TEXT,digest TEXT,presentation TEXT);
             CREATE TABLE spine_image_slots(spine_id TEXT,paragraph_index INTEGER,occurrence INTEGER,offset_utf16 INTEGER);
             INSERT INTO publisher_books VALUES('b',1,'{}');
             INSERT INTO spine_items VALUES('s','b',0,'chapter',4,'abc');
             INSERT INTO publisher_chapters VALUES('s','inline4:abc','ok');
             INSERT INTO spine_image_slots VALUES('s',2,11,NULL),('s',1,5,0),('s',3,16,NULL),('other',0,17,NULL);"
        )?;
        let layout = || {
            db.query_row(PRESENTATION, params!["b", 0], |r| {
                r.get::<_, Option<String>>(2)
            })
        };
        assert_eq!(layout()?.as_deref(), Some("ok"));
        db.execute("UPDATE publisher_books SET version=2", [])?;
        assert_eq!(layout()?.as_deref(), Some("ok"));
        db.execute("UPDATE spine_items SET content_version=3", [])?;
        assert!(layout()?.is_none());
        db.execute("UPDATE spine_items SET content_version=4", [])?;
        db.execute("UPDATE publisher_chapters SET digest='inline3:abc'", [])?;
        assert!(layout()?.is_none());
        let mut chapter = json!({"paragraphs":[{"text":""},{"text":"A"},{"text":""},{"text":""}]});
        bind_block_images(&db, "s", &mut chapter)?;
        let paras = &chapter["paragraphs"];
        assert!(paras[0].get("imageOccurrence").is_none());
        assert!(paras[1].get("imageOccurrence").is_none());
        assert_eq!(paras[2]["imageOccurrence"], 11);
        assert_eq!(paras[3]["imageOccurrence"], 16);
        Ok(())
    }
}
