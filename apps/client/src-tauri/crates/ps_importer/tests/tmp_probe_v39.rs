//! Regression coverage for mixed navigation and legacy image footnotes.
use anyhow::Result;
use ps_db::{Partition, TextLocator};
use ps_importer::{
    EPUB_CLASSIFIER_VERSION, EPUB_CONTENT_VERSION, EPUB_SEMANTIC_VERSION, Mode, import,
    upgrade_epub,
};
use rusqlite::params;
use serde_json::{Value, json};
use std::fs::File;
use std::io::{Cursor, Write};
use zip::{ZipWriter, write::SimpleFileOptions};

fn start_book(file: File, items: &str, spine: &str, body: &str) -> Result<ZipWriter<File>> {
    let mut zip = ZipWriter::new(file);
    let opt = SimpleFileOptions::default();
    zip.start_file("META-INF/container.xml", opt)?;
    zip.write_all(br#"<container><rootfile full-path="book.opf"/></container>"#)?;
    zip.start_file("book.opf", opt)?;
    write!(
        zip,
        "<package><manifest>
        <item id='page' href='page.xhtml' media-type='application/xhtml+xml'/>{items}
        </manifest><spine><itemref idref='page'/>{spine}</spine></package>"
    )?;
    zip.start_file("page.xhtml", opt)?;
    write!(
        zip,
        "<html xmlns:epub='http://www.idpf.org/2007/ops'><body>{body}</body></html>"
    )?;
    Ok(zip)
}

#[test]
fn mixed_chapter_nav_does_not_swallow_notes() -> Result<()> {
    for nav_count in [2usize, 3, 4] {
        let dir = tempfile::tempdir()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let path = dir.path().join("mixed.epub");
        let mut items = String::from(
            "<item id='notes' href='notes.xhtml' media-type='application/xhtml+xml'/>",
        );
        let mut spine = String::new();
        let mut nav = String::from("<div class='links'>");
        for i in 1..=4 {
            items.push_str(&format!(
                "<item id='ch{i}' href='ch{i}.xhtml' media-type='application/xhtml+xml'/>"
            ));
            spine.push_str(&format!("<itemref idref='ch{i}'/>"));
            if i <= nav_count {
                nav.push_str(&format!("<a href='ch{i}.xhtml'>第{i}章</a>"));
            }
        }
        nav.push_str("</div>");
        let body = format!(
            r#"<p>正文<sup>4</sup>与<a role="doc-noteref" href="notes.xhtml#n5">[5]</a></p>{nav}<h2>注释</h2><p>⁴ 四注正文</p>"#
        );
        let mut zip = start_book(File::create(&path)?, &items, &spine, &body)?;
        let opt = SimpleFileOptions::default();
        zip.start_file("notes.xhtml", opt)?;
        zip.write_all(r#"<html><body><p id="n5">[5] 五注正文</p></body></html>"#.as_bytes())?;
        for i in 1..=4 {
            zip.start_file(format!("ch{i}.xhtml"), opt)?;
            write!(zip, "<html><body><p>{i}</p></body></html>")?;
        }
        zip.finish()?;
        let id = import(&mut p, &path, Mode::Link)?;
        assert!(p.db.query_row(
            "SELECT semantic_version=?2 AND semantic_generation>0 FROM local_books WHERE id=?1",
            params![id, EPUB_SEMANTIC_VERSION],
            |r| r.get::<_, bool>(0),
        )?);
        let mut stmt = p.db.prepare(
            "SELECT l.channel,l.label,coalesce(d.body_text,'')
             FROM epub_links l LEFT JOIN epub_definitions d USING(book_id,generation,definition_id)
             JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
             WHERE l.book_id=? AND l.chapter_index=0 ORDER BY l.ordinal",
        )?;
        let rows = stmt
            .query_map([&id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(rows.len(), nav_count + 2);
        for (label, body) in [("4", "四注正文"), ("[5]", "五注正文")] {
            assert!(
                rows.iter()
                    .any(|(channel, text, definition)| channel == "annotation"
                        && text == label
                        && definition.contains(body)),
                "missing note {label} with {nav_count} chapter links"
            );
        }
        for i in 1..=nav_count {
            assert!(rows.contains(&("navigation".into(), format!("第{i}章"), String::new())));
        }
    }
    Ok(())
}

#[test]
fn legacy_icon_footnote_book_upgrades_and_relocates() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let path = dir.path().join("legacy.epub");
    let body = "<p>甲<a class='duokan-footnote' href='#ftn1'><img src='icon.png'/></a>乙</p>\
                <aside class='duokan-footnote-item' id='ftn1'><p>注释正文</p></aside>";
    let mut zip = start_book(
        File::create(&path)?,
        "<item id='icon' href='icon.png' media-type='image/png'/>",
        "",
        body,
    )?;
    let mut pixels = image::RgbaImage::from_pixel(16, 16, image::Rgba([255, 255, 255, 0]));
    for y in 3..13 {
        for x in 6..10 {
            pixels.put_pixel(x, y, image::Rgba([16, 16, 16, 255]));
        }
    }
    let mut png = Cursor::new(Vec::new());
    pixels.write_to(&mut png, image::ImageFormat::Png)?;
    zip.start_file("icon.png", SimpleFileOptions::default())?;
    zip.write_all(png.get_ref())?;
    zip.finish()?;

    let id = import(&mut p, &path, Mode::Link)?;
    let spine = format!("{id}-0");
    let lines = |p: &Partition| -> Result<Vec<String>> {
        Ok(ps_db::content::read_chapter_content(&p.db, &spine)?.paragraphs)
    };
    assert_eq!(lines(&p)?, ["甲乙", "注释正文"]);
    p.db.execute(
        "UPDATE spine_items SET paragraphs_json=?,paragraphs_blob=NULL,content_version=2,title_meta_json=NULL WHERE id=?",
        params![r#"["甲※乙","注释正文"]"#, spine],
    )?;
    p.db.execute_batch(
        "DELETE FROM epub_links; DELETE FROM epub_definitions;
        UPDATE local_books SET semantic_version=0,semantic_generation=0;
        UPDATE spine_image_slots SET classifier_version=0,target_ref_id=NULL;
        DELETE FROM pending_fts_index;",
    )?;
    let point = TextLocator {
        chapter_index: 0,
        chapter_key: "page.xhtml".into(),
        paragraph_index: 0,
        offset_utf16: 2,
    };
    p.db.execute(
        "INSERT INTO bookmarks(id,book_id,chapter_index,chapter_key,chapter_title,excerpt,created_at)
         VALUES('bm',?,0,'page.xhtml','第 1 章','乙',1)",
        [&id],
    )?;
    p.db.execute(
        "INSERT INTO preferences(target_kind,target_id,key,value_json) VALUES('book',?,'bookmark.locator:bm',?)",
        params![id, serde_json::to_string(&point)?],
    )?;
    p.save_locator(&id, &point, Some(60.0))?;
    let read = |sql: &str| -> Result<Value> {
        Ok(serde_json::from_str(
            &p.db.query_row(sql, [], |r| r.get::<_, String>(0))?,
        )?)
    };
    let check_locators = |offset: usize| -> Result<()> {
        let bookmark = json!({
            "chapterIndex": 0, "chapterKey": "page.xhtml",
            "paragraphIndex": 0, "offsetUtf16": offset
        });
        assert_eq!(
            read("SELECT value_json FROM preferences WHERE key='bookmark.locator:bm'")?,
            bookmark
        );
        // save_locator also stores the legacy offset and the reading percentage.
        let mut progress = bookmark;
        progress["offset"] = json!(offset);
        progress["progressPercent"] = json!(60.0);
        for sql in [
            "SELECT current_locator FROM reading_progress",
            "SELECT furthest_locator FROM reading_progress",
        ] {
            assert_eq!(read(sql)?, progress, "{sql}");
        }
        Ok(())
    };
    check_locators(2)?;
    p.db.execute(
        "INSERT INTO marks(id,book_id,kind,locator_json,quote,note,updated_at)
         VALUES('m',?,'highlight',?,'乙','保留',42)",
        params![
            id,
            json!({"chapterIndex":0,"chapterKey":"page.xhtml","paragraphIndex":0,
            "startUtf16":2,"endUtf16":3})
            .to_string()
        ],
    )?;

    upgrade_epub(&p, &id, &mut File::open(&path)?)?;
    assert_eq!(lines(&p)?, ["甲乙", "注释正文"]);
    assert!(p.db.query_row(
        "SELECT count(*)=1 FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
         JOIN spine_image_slots s ON s.spine_id=l.spine_id AND s.occurrence=l.image_occurrence
         WHERE l.book_id=?1 AND l.generation=1 AND l.channel='annotation' AND l.source_kind='image'
         AND l.start_utf16=1 AND l.end_utf16 IS NULL AND s.offset_utf16=1
          AND s.kind='note-icon' AND s.semantic='note-icon' AND s.action='annotation'
          AND s.placement='inline' AND s.classifier_version=?2 AND s.target_ref_id=l.link_id
          AND d.body_text='注释正文'",
        params![id, EPUB_CLASSIFIER_VERSION], |r| r.get::<_, bool>(0))?);
    check_locators(1)?;
    assert_eq!(
        p.db.query_row("SELECT furthest_offset FROM reading_progress", [], |r| r
            .get::<_, i64>(0))?,
        ps_db::pack_locator_offset(0, 1)
    );
    let mark = read(
        "SELECT locator_json FROM marks WHERE id='m' AND quote='乙' AND note='保留' AND updated_at=42",
    )?;
    assert_eq!(mark["startUtf16"], 1);
    assert_eq!(mark["endUtf16"], 2);
    assert_eq!(mark["prefix"], "甲");
    assert_eq!(
        p.db.execute("DELETE FROM pending_fts_index WHERE book_id=?", [&id])?,
        1
    );
    upgrade_epub(&p, &id, &mut File::open(&path)?)?;
    assert_eq!(
        p.db.execute("DELETE FROM pending_fts_index WHERE book_id=?", [&id])?,
        0
    );
    check_locators(1)?;
    // A second upgrade of an already current book must keep the first generation.
    assert!(p.db.query_row(
        "SELECT semantic_version=?2 AND semantic_generation=1 AND
         (SELECT content_version FROM spine_items WHERE id=?3)=?4 AND
         (SELECT count(*) FROM epub_links WHERE book_id=?1 AND generation<>1)=0 AND
         (SELECT count(*) FROM epub_links WHERE book_id=?1 AND generation=1
          AND source_kind='image' AND start_utf16=1)=1 FROM local_books WHERE id=?1",
        params![id, EPUB_SEMANTIC_VERSION, spine, EPUB_CONTENT_VERSION],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}
