//! End-to-end EPUB fixtures for image classification and legacy locator upgrades.
use anyhow::Result;
use ps_db::Partition;
use ps_importer::{
    EPUB_CLASSIFIER_VERSION, EPUB_CONTENT_VERSION, EPUB_SEMANTIC_VERSION, EpubUpgrade, Mode,
    import, upgrade_epub, upgrade_epub_prioritized,
};
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Cursor, Write},
    path::PathBuf,
};
use zip::{ZipWriter, write::SimpleFileOptions};

const ICON: &str = "<a role='doc-noteref' href='#ftn1'><img class='small' src='a.png'/></a>";
const NOTE: &str = "<aside role='doc-footnote' id='ftn1'><p>注释正文</p></aside>";

struct Book {
    p: Partition,
    id: String,
    path: PathBuf,
    // Close the database before removing its directory on Windows.
    _dir: tempfile::TempDir,
}

impl Book {
    fn open(body: &str) -> Result<Self> {
        Self::with_image(body, 512, 512)
    }

    fn with_image(body: &str, width: u32, height: u32) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("images.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        let opt = SimpleFileOptions::default();
        zip.start_file("META-INF/container.xml", opt)?;
        zip.write_all(br#"<container><rootfile full-path="book.opf"/></container>"#)?;
        zip.start_file("book.opf", opt)?;
        zip.write_all(
            br#"<package><manifest>
            <item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>
            <item id="img" href="a.png" media-type="image/png"/>
            <item id="bad" href="bad.png" media-type="image/png"/>
            <item id="glyph" href="g.png" media-type="image/png"/>
            <item id="css" href="a.css" media-type="text/css"/>
            </manifest><spine><itemref idref="a"/></spine></package>"#,
        )?;
        zip.start_file("a.xhtml", opt)?;
        write!(
            zip,
            "<html><head><link rel='stylesheet' type='text/css' href='a.css'/></head>\
                     <body>{body}</body></html>"
        )?;
        zip.start_file("a.css", opt)?;
        zip.write_all(b"img.small { width: 1em; height: 1em; vertical-align: baseline; }")?;
        zip.start_file("bad.png", opt)?;
        zip.write_all(b"\x89PNG\r\n\x1a\n")?;
        zip.start_file("g.png", opt)?;
        let mut glyph = image::GrayImage::from_pixel(16, 16, image::Luma([255]));
        for y in 2..14 {
            glyph.put_pixel(8, y, image::Luma([0]));
        }
        let mut mask = Cursor::new(Vec::new());
        glyph.write_to(&mut mask, image::ImageFormat::Png)?;
        zip.write_all(mask.get_ref())?;
        zip.start_file("a.png", opt)?;
        let mut pixels =
            image::RgbaImage::from_pixel(width, height, image::Rgba([255, 255, 255, 0]));
        for y in height / 6..height * 5 / 6 {
            for x in width * 2 / 5..width * 3 / 5 {
                pixels.put_pixel(x, y, image::Rgba([36, 68, 120, 255]));
            }
        }
        let mut png = Cursor::new(Vec::new());
        pixels.write_to(&mut png, image::ImageFormat::Png)?;
        zip.write_all(png.get_ref())?;
        zip.finish()?;
        let mut p = Partition::open(dir.path(), "device")?;
        let id = import(&mut p, &path, Mode::Link)?;
        Ok(Self {
            p,
            id,
            path,
            _dir: dir,
        })
    }

    fn upgrade(&self) -> Result<()> {
        upgrade_epub(&self.p, &self.id, &mut File::open(&self.path)?)
    }

    fn paragraphs(&self) -> Result<Vec<String>> {
        Ok(ps_db::content::read_chapter_content(&self.p.db, &format!("{}-0", self.id))?.paragraphs)
    }

    fn legacy(&self, first: &str) -> Result<()> {
        let mut lines = self.paragraphs()?;
        lines[0] = first.into();
        self.p.db.execute(
            "UPDATE spine_items SET paragraphs_json=?,paragraphs_blob=NULL,content_version=3 WHERE book_id=?",
            params![serde_json::to_string(&lines)?, self.id],
        )?;
        self.p.db.execute_batch(
            "UPDATE local_books SET semantic_version=1,semantic_generation=7;
             DELETE FROM epub_links;
             DELETE FROM epub_definitions;
             DELETE FROM pending_fts_index;
             UPDATE publisher_books SET manifest=json_set(manifest,'$._inline',3,'$._classifier',0);
             UPDATE publisher_chapters SET digest='inline3:old';",
        )?;
        Ok(())
    }

    fn check_generation(&self, generation: i64) -> Result<()> {
        assert!(self.p.db.query_row(
            "SELECT s.content_version=?3 AND c.digest='inline'||?3||':'||s.content_digest
             AND json_extract(p.manifest,'$._inline')=?3
             AND json_extract(p.manifest,'$._classifier')=?4
             AND b.semantic_version=?5 AND b.semantic_generation=?2
             FROM spine_items s JOIN publisher_chapters c ON c.spine_id=s.id
             JOIN publisher_books p ON p.book_id=s.book_id JOIN local_books b ON b.id=s.book_id
             WHERE s.book_id=?1 AND s.ordinal=0",
            params![
                self.id,
                generation,
                EPUB_CONTENT_VERSION,
                EPUB_CLASSIFIER_VERSION,
                EPUB_SEMANTIC_VERSION
            ],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }

    fn check_icon(&self, paragraph: usize, offset: usize) -> Result<()> {
        // Join the occurrence as well as the resource. A second use of the same
        // raster must not supply the annotation's position or its image kind.
        assert!(self.p.db.query_row(
            "SELECT count(*)=1 FROM spine_image_slots s
             JOIN spine_images i ON i.spine_id=s.spine_id AND i.ordinal=s.image_ordinal
             JOIN epub_links l ON l.spine_id=s.spine_id AND l.image_occurrence=s.occurrence
             JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
             JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
                AND d.definition_id=l.definition_id
             WHERE b.id=?1 AND i.href='a.png' AND i.width=512 AND i.height=512
             AND s.kind='note-icon' AND s.paragraph_index=?2 AND s.offset_utf16=?3
             AND s.semantic='note-icon' AND s.placement='inline' AND s.action='annotation'
             AND s.classifier_version=?4 AND s.target_ref_id=l.link_id
             AND l.channel='annotation' AND l.source_kind='image'
             AND l.paragraph_index=?2 AND l.start_utf16=?3 AND l.end_utf16 IS NULL
             AND d.body_text='注释正文'",
            params![self.id, paragraph, offset, EPUB_CLASSIFIER_VERSION],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    }

    fn mark(&self, id: &str, kind: &str, anchor: Value, quote: Option<&str>) -> Result<()> {
        self.p.db.execute(
            "INSERT INTO marks(id,book_id,kind,locator_json,quote,note,updated_at)
             VALUES(?,?,?,?,?,'保留',42)",
            params![id, self.id, kind, anchor.to_string(), quote],
        )?;
        Ok(())
    }

    fn anchor(&self, id: &str, quote: Option<&str>) -> Result<Value> {
        let raw: String = self.p.db.query_row(
            "SELECT locator_json FROM marks WHERE id=? AND quote IS ? AND note='保留' AND updated_at=42",
            params![id, quote], |r| r.get(0))?;
        Ok(serde_json::from_str(&raw)?)
    }
}

#[test]
fn legacy_and_current_marker_classes_bind_only_their_own_occurrences() -> Result<()> {
    let b = Book::with_image(
        "<p>𠮷<a href='#alpha'><img class='note-icon' src='a.png'/></a>甲\
         <a href='#beta'><img class='note-marker' src='a.png'/></a>乙\
         <img class='note-marker-extra' src='a.png'/></p>\
         <aside role='doc-footnote' id='alpha'>甲注</aside>\
         <aside role='doc-footnote' id='beta'>乙注</aside>",
        32,
        32,
    )?;
    assert_eq!(b.paragraphs()?, ["𠮷甲乙", "甲注", "乙注"]);
    let mut stmt = b.p.db.prepare(
        "SELECT s.occurrence,s.offset_utf16,d.body_text
         FROM spine_image_slots s
         JOIN epub_links l ON l.spine_id=s.spine_id AND l.image_occurrence=s.occurrence
                          AND l.link_id=s.target_ref_id
         JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
         JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
                                AND d.definition_id=l.definition_id
         WHERE s.kind='note-icon' AND s.semantic='note-icon' AND s.action='annotation'
           AND s.placement='inline' AND s.classifier_version=? AND l.channel='annotation'
           AND l.source_kind='image' AND l.start_utf16=s.offset_utf16
           AND l.paragraph_index=0 AND s.paragraph_index=0 ORDER BY s.occurrence",
    )?;
    let rows = stmt
        .query_map([EPUB_CLASSIFIER_VERSION], |row| {
            Ok((
                row.get::<_, usize>(0)?,
                row.get::<_, usize>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(rows, [(0, 2, "甲注".into()), (1, 3, "乙注".into())]);
    assert!(b.p.db.query_row(
        "SELECT kind<>'note-icon' AND action<>'annotation' AND target_ref_id IS NULL
         FROM spine_image_slots WHERE occurrence=2",
        [],
        |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn wide_plate_next_to_a_number_stays_a_block_and_the_number_remains_clickable() -> Result<()> {
    let b = Book::with_image(
        "<p>图前</p><p><img src='a.png'/><a role='doc-noteref' href='#ftn1'>[1]</a></p>\
         <p>图后</p><aside id='ftn1' role='doc-footnote'>图注正文</aside>",
        1200,
        180,
    )?;
    assert_eq!(b.paragraphs()?, ["图前", "", "[1]", "图后", "图注正文"]);
    assert!(b.p.db.query_row(
        "SELECT count(*)=1 FROM spine_image_slots s
         JOIN spine_images i ON i.spine_id=s.spine_id AND i.ordinal=s.image_ordinal
         WHERE i.width=1200 AND i.height=180 AND s.paragraph_index=1
           AND s.kind='illustration' AND s.semantic='illustration' AND s.placement='block'
           AND s.action='zoom' AND s.offset_utf16 IS NULL AND s.target_ref_id IS NULL",
        [],
        |r| r.get::<_, bool>(0),
    )?);
    assert!(b.p.db.query_row(
        "SELECT count(*)=1 FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
         WHERE l.channel='annotation' AND l.source_kind='text' AND l.image_occurrence IS NULL
           AND l.label='[1]' AND l.paragraph_index=2 AND l.start_utf16=0 AND l.end_utf16=3
           AND d.body_text='图注正文'",
        [],
        |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn mixed_note_link_svg_glyph_formula_and_illustration_keep_their_roles() -> Result<()> {
    let b = Book::open(&format!(
        "<p>𠮷{ICON}甲<a href='#ftn2'><img src='a.png' style='height:0.8em'/></a>乙\
         <svg class='gaiji' width='1em' height='1em' aria-label='𠮷'>\
         <image href='g.png' width='512' height='512'/></svg>丙\
         <img class='formula' src='a.png' style='width:4em;height:1em'/>丁</p>\
         <figure><img src='a.png'/></figure>{NOTE}\
         <aside role='doc-footnote' id='ftn2'><p>次注</p></aside>"
    ))?;
    assert_eq!(b.paragraphs()?, ["𠮷甲乙丙丁", "", "注释正文", "次注"]);
    b.check_icon(0, 2)?;
    assert!(b.p.db.query_row(
        "SELECT count(*)=5 AND count(DISTINCT occurrence)=5
         AND sum(kind='note-icon' AND offset_utf16 IN (2,3) AND placement='inline'
                 AND display_height_em<=1 AND action='annotation')=2
         AND sum(kind='glyph' AND alt='𠮷' AND offset_utf16=4 AND display_width_em=1
                 AND action='none')=1
         AND sum(kind='formula' AND offset_utf16=5 AND display_width_em=4
                 AND action='preview')=1
         AND sum(kind='illustration' AND placement='block' AND offset_utf16 IS NULL
                 AND action='zoom' AND paragraph_index=1)=1
         FROM spine_image_slots WHERE classifier_version=?",
        [EPUB_CLASSIFIER_VERSION],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}

#[test]
fn repair_reclassifies_bound_occurrences_without_reusing_the_first_size() -> Result<()> {
    let b = Book::open(&format!(
        "<p>𠮷{ICON}乙</p><figure><img src='a.png' style='width:12em;height:9em'/></figure>{NOTE}"
    ))?;
    let verify = || -> Result<()> {
        b.check_icon(0, 2)?;
        assert!(b.p.db.query_row(
            "SELECT count(*)=2 AND count(DISTINCT image_ordinal)=1
             AND sum(occurrence=0 AND placement='inline' AND action='annotation'
                     AND display_width_em=1 AND display_height_em=1 AND vertical_align='baseline'
                     AND offset_utf16=2 AND confidence='explicit')=1
             AND sum(occurrence=1 AND placement='block' AND action='zoom'
                     AND display_width_em=12 AND display_height_em=9 AND vertical_align IS NULL
                     AND offset_utf16 IS NULL AND target_ref_id IS NULL)=1
             FROM spine_image_slots WHERE classifier_version=? AND size_source='publisher'",
            [EPUB_CLASSIFIER_VERSION],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    };
    verify()?;
    b.p.db.execute_batch(
        "UPDATE spine_image_slots SET classifier_version=0,display_width_em=NULL,
                target_ref_id=NULL,action=NULL,offset_utf16=NULL;",
    )?;
    ps_importer::repair_epub_images(&b.p, &b.id, &mut File::open(&b.path)?)?;
    verify()?;
    let generation = || {
        b.p.db
            .query_row("SELECT semantic_generation FROM local_books", [], |r| {
                r.get::<_, i64>(0)
            })
    };
    let repaired = generation()?;
    ps_importer::repair_epub_images(&b.p, &b.id, &mut File::open(&b.path)?)?;
    assert_eq!(generation()?, repaired);
    verify()?;
    b.p.db.execute_batch(
        "UPDATE spine_image_slots SET classifier_version=0,display_height_em=NULL,
                target_ref_id=NULL,action=NULL,vertical_align=NULL;",
    )?;
    let mut published = Vec::new();
    upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, Some(0), |i| {
        published.push(i)
    })?;
    assert_eq!(published, [0]);
    b.check_generation(repaired + 1)?;
    verify()
}

#[test]
fn image_repair_and_upgrade_keep_only_the_current_printed_index() -> Result<()> {
    let b = Book::open(
        "<h1>索引</h1><p>𠮷字 102</p><p>插图 217</p><figure><img src='a.png'/></figure>",
    )?;
    let check_index = |generation: i64| -> Result<()> {
        // Count all rows for the book, including any stale or orphaned entries.
        assert!(b.p.db.query_row(
            "SELECT count(*)=2 AND count(l.link_id)=2 AND sum(e.generation=?2)=2
             AND sum(e.term='𠮷字' AND e.printed_label='102'
                     AND e.source_start_utf16=4 AND e.source_end_utf16=7)=1
             AND sum(e.term='插图' AND e.printed_label='217'
                     AND e.source_start_utf16=3 AND e.source_end_utf16=6)=1
             FROM epub_index_entries e LEFT JOIN epub_links l
               ON l.book_id=e.book_id AND l.generation=e.generation AND l.link_id=e.entry_id
             WHERE e.book_id=?1",
            params![b.id, generation],
            |r| r.get::<_, bool>(0)
        )?);
        Ok(())
    };
    b.check_generation(1)?;
    check_index(1)?;
    // Repairing a stale classification on current text must not downgrade it.
    b.p.db
        .execute("UPDATE spine_image_slots SET classifier_version=1", [])?;
    ps_importer::repair_epub_images(&b.p, &b.id, &mut File::open(&b.path)?)?;
    // Restoring only the slot classification reuses the verified sources.
    b.check_generation(1)?;
    check_index(1)?;
    assert!(!EpubUpgrade::needed(&b.p.db, &b.id)?);

    // A v3.9.1 book still needs a full upgrade, even with unchanged prose.
    b.p.db.execute_batch(
        "UPDATE local_books SET semantic_version=2;
         UPDATE spine_items SET content_version=4;
         UPDATE publisher_chapters SET digest='inline4:old';
         UPDATE publisher_books SET manifest=json_set(manifest,'$._inline',4,'$._classifier',1);
         UPDATE spine_image_slots SET classifier_version=1;",
    )?;
    assert!(EpubUpgrade::needed(&b.p.db, &b.id)?);
    b.upgrade()?;
    b.check_generation(2)?;
    check_index(2)?;
    assert_eq!(
        EpubUpgrade::run(
            &b.p,
            &b.id,
            Some(&mut File::open(&b.path)?),
            None,
            |_| panic!("already current")
        )?,
        EpubUpgrade::Current
    );
    check_index(2)?;
    assert_eq!(
        EpubUpgrade::reparse(&b.p, &b.id, &mut File::open(&b.path)?, |_| {})?,
        EpubUpgrade::Upgraded
    );
    b.check_generation(3)?;
    check_index(3)
}

#[test]
fn changed_source_and_unsafe_locator_leave_old_index_until_safe_retry() -> Result<()> {
    let b = Book::open(&format!("<p>𠮷{ICON}乙</p>{NOTE}"))?;
    let other = Book::open("<p>其他正文</p>")?;
    b.legacy("𠮷※乙")?;
    b.mark(
        "point",
        "note",
        json!({"chapterIndex":0,"paragraphIndex":0,"offsetUtf16":1}),
        None,
    )?;
    b.p.db.execute(
        "INSERT INTO epub_index_entries(book_id,generation,entry_id,chapter_index,term)
         VALUES(?,7,'old',0,'old')",
        [&b.id],
    )?;
    for path in [&other.path, &b.path] {
        assert!(upgrade_epub(&b.p, &b.id, &mut File::open(path)?).is_err());
        assert_eq!(b.paragraphs()?[0], "𠮷※乙");
        assert_eq!(b.anchor("point", None)?["offsetUtf16"], 1);
        assert!(b.p.db.query_row(
            "SELECT semantic_generation=7 AND semantic_version=1
             AND EXISTS(SELECT 1 FROM epub_index_entries WHERE generation=7)
             AND NOT EXISTS(SELECT 1 FROM pending_fts_index) FROM local_books",
            [],
            |r| r.get::<_, bool>(0)
        )?);
    }
    b.p.db.execute(
        "UPDATE marks SET locator_json=json_set(locator_json,'$.offsetUtf16',3) WHERE id='point'",
        [],
    )?;
    b.upgrade()?;
    b.check_generation(8)?;
    b.check_icon(0, 2)?;
    assert_eq!(b.anchor("point", None)?["offsetUtf16"], 2);
    assert!(b.p.db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM epub_index_entries WHERE generation<>8)",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}

#[test]
fn stylesheet_shrinks_high_resolution_note_without_splitting_prose() -> Result<()> {
    let b = Book::open(&format!("<p>𠮷甲{ICON}乙</p>{NOTE}"))?;
    assert_eq!(b.paragraphs()?, ["𠮷甲乙", "注释正文"]);
    b.check_icon(0, 3)?;
    assert_eq!(
        b.p.db
            .query_row("SELECT count(*) FROM spine_image_slots", [], |r| r
                .get::<_, usize>(0))?,
        1
    );
    Ok(())
}

#[test]
fn zhushi_content_alone_does_not_turn_an_illustration_into_a_note() -> Result<()> {
    let b = Book::open("<div class='zhushi-content'><p>上</p><img src='a.png'/><p>下</p></div>")?;
    assert_eq!(b.paragraphs()?, ["上", "", "下"]);
    assert!(b.p.db.query_row(
        "SELECT count(*)=1 AND min(kind)='illustration' AND min(paragraph_index)=1
         AND count(offset_utf16)=0 AND NOT EXISTS(SELECT 1 FROM epub_links)
         FROM spine_image_slots",
        [],
        |r| r.get::<_, bool>(0)
    )?);
    Ok(())
}

#[test]
fn printed_marker_adjacent_to_an_icon_survives_utf16_and_multispan_relocation() -> Result<()> {
    let b = Book::open(&format!("<p>𠮷{ICON}※乙</p><p>下文</p>{NOTE}"))?;
    b.legacy("𠮷※※乙")?;
    b.mark(
        "real",
        "highlight",
        json!({"chapterIndex":0,"paragraphIndex":0,
        "startUtf16":3,"endUtf16":4}),
        Some("※"),
    )?;
    b.mark(
        "across",
        "note",
        json!({"chapterKey":"a.xhtml","paragraphIndex":0,
        "startUtf16":2,"endUtf16":5,"spans":[
            {"paragraphIndex":0,"startUtf16":2,"endUtf16":5},
            {"paragraphIndex":1,"startUtf16":0,"endUtf16":1}
        ]}),
        Some("※※乙\n下"),
    )?;
    b.mark(
        "point",
        "note",
        json!({"chapterIndex":0,"paragraphIndex":0,
        "startUtf16":3,"endUtf16":3,"offset":3}),
        None,
    )?;
    b.p.db.execute(
        "INSERT INTO bookmarks VALUES('rb:0:3:old',?,0,'a.xhtml','章','※乙',1)",
        [&b.id],
    )?;
    b.upgrade()?;
    b.check_generation(8)?;
    b.check_icon(0, 2)?;
    assert_eq!(b.paragraphs()?, ["𠮷※乙", "下文", "注释正文"]);
    let real = b.anchor("real", Some("※"))?;
    assert_eq!(real["startUtf16"], 2);
    assert_eq!(real["endUtf16"], 3);
    assert_eq!(real["prefix"], "𠮷");
    assert_eq!(real["suffix"], "乙");
    let across = b.anchor("across", Some("※乙\n下"))?;
    assert_eq!(across["exact"], "※乙\n下");
    assert_eq!(across["chapterIndex"], 0);
    assert_eq!(across["spans"][0]["startUtf16"], 2);
    assert_eq!(across["spans"][0]["endUtf16"], 4);
    ps_importer::verify_mark_spans(&across, "※乙\n下", &b.paragraphs()?)
        .expect("relocated spans match");
    let point = b.anchor("point", None)?;
    for field in ["offset", "offsetUtf16", "startUtf16", "endUtf16"] {
        assert_eq!(point[field], 2);
    }
    assert_eq!(b.p.db.query_row(
        "SELECT json_extract(value_json,'$.offsetUtf16') FROM preferences WHERE key='bookmark.locator:rb:0:3:old'",
        [], |r| r.get::<_,usize>(0))?, 2);
    Ok(())
}

#[test]
fn one_resource_can_supply_two_independent_occurrences() -> Result<()> {
    let b = Book::open(&format!(
        "<p>甲{ICON}乙</p><figure><img src='a.png'/></figure>{NOTE}"
    ))?;
    for upgraded in [false, true] {
        if upgraded {
            b.legacy("甲※乙")?;
            b.mark(
                "picture",
                "note",
                json!({"chapterIndex":0,"paragraphIndex":1,"offsetUtf16":0}),
                None,
            )?;
            b.upgrade()?;
            let point = b.anchor("picture", None)?;
            assert_eq!(point["paragraphIndex"], 1);
            assert_eq!(point["offsetUtf16"], 0);
        }
        b.check_icon(0, 1)?;
        assert_eq!(b.paragraphs()?, ["甲乙", "", "注释正文"]);
        assert!(b.p.db.query_row(
            "SELECT count(*)=2 AND count(DISTINCT occurrence)=2 AND count(DISTINCT image_ordinal)=1
             AND sum(kind='illustration' AND offset_utf16 IS NULL AND paragraph_index=1)=1
             FROM spine_image_slots",
            [],
            |r| r.get::<_, bool>(0)
        )?);
    }
    Ok(())
}

#[test]
fn damaged_preceding_resource_does_not_shift_the_annotation_occurrence() -> Result<()> {
    let b = Book::open(&format!(
        "<p><img src='bad.png'/></p><p>前{ICON}后</p>{NOTE}"
    ))?;
    let lines = b.paragraphs()?;
    let paragraph = lines
        .iter()
        .position(|s| s == "前后")
        .expect("unbroken prose");
    b.check_icon(paragraph, 1)?;
    assert_eq!(
        b.p.db.query_row(
            "SELECT count(*) FROM spine_images WHERE href='bad.png'",
            [],
            |r| r.get::<_, usize>(0)
        )?,
        0
    );
    b.upgrade()?;
    b.check_icon(paragraph, 1)
}

#[test]
fn zero_width_icon_paragraph_keeps_its_own_position() -> Result<()> {
    let b = Book::open(&format!("<p>{ICON}</p><p>后文</p>{NOTE}"))?;
    assert_eq!(b.paragraphs()?, ["", "后文", "注释正文"]);
    b.check_icon(0, 0)?;
    b.legacy("※")?;
    b.mark(
        "icon",
        "note",
        json!({"chapterIndex":0,"paragraphIndex":0,
        "startUtf16":0,"endUtf16":1}),
        Some("※"),
    )?;
    b.upgrade()?;
    b.check_icon(0, 0)?;
    let point = b.anchor("icon", Some(""))?;
    assert_eq!(point["paragraphIndex"], 0);
    assert_eq!(point["startUtf16"], 0);
    assert_eq!(point["endUtf16"], 0);
    Ok(())
}

#[test]
fn stale_image_kinds_and_missing_offsets_rebuild_even_when_text_matches() -> Result<()> {
    let b = Book::open(&format!("<p>甲{ICON}乙</p>{NOTE}"))?;
    b.legacy("甲乙")?;
    b.p.db
        .execute_batch("UPDATE spine_image_slots SET kind='illustration',offset_utf16=NULL;")?;
    b.upgrade()?;
    b.check_generation(8)?;
    b.check_icon(0, 1)?;
    b.p.db
        .execute_batch("UPDATE spine_image_slots SET offset_utf16=NULL;")?;
    b.upgrade()?;
    b.check_generation(9)?;
    b.check_icon(0, 1)?;
    assert_eq!(
        b.p.db
            .query_row("SELECT count(*) FROM pending_fts_index", [], |r| r
                .get::<_, usize>(0))?,
        0
    );
    Ok(())
}

#[test]
fn failed_semantic_publication_rolls_back_relocated_marks_and_can_retry() -> Result<()> {
    let b = Book::open(&format!("<p>甲{ICON}乙</p>{NOTE}"))?;
    b.legacy("甲※乙")?;
    b.mark(
        "span",
        "highlight",
        json!({"chapterIndex":0,"paragraphIndex":0,
        "startUtf16":0,"endUtf16":3}),
        Some("甲※乙"),
    )?;
    b.p.db.execute_batch(
        "CREATE TEMP TRIGGER reject_publish AFTER UPDATE OF semantic_generation ON local_books
         BEGIN SELECT RAISE(ABORT,'test publication failure'); END;",
    )?;
    let mut callbacks = Vec::new();
    let result = upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, None, |i| {
        callbacks.push(i)
    });
    assert!(format!("{:#}", result.unwrap_err()).contains("test publication failure"));
    assert!(callbacks.is_empty());
    assert!(b.p.db.is_autocommit());
    assert_eq!(b.paragraphs()?[0], "甲※乙");
    assert_eq!(b.anchor("span", Some("甲※乙"))?["endUtf16"], 3);
    assert!(b.p.db.query_row(
        "SELECT semantic_generation=7 AND semantic_version=1
         AND (SELECT json_extract(manifest,'$._classifier') FROM publisher_books)=0
         AND NOT EXISTS(SELECT 1 FROM pending_fts_index)
         AND NOT EXISTS(SELECT 1 FROM epub_links) FROM local_books",
        [],
        |r| r.get::<_, bool>(0)
    )?);

    b.p.db.execute_batch("DROP TRIGGER reject_publish;")?;
    upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, None, |i| {
        assert!(b.p.db.is_autocommit());
        callbacks.push(i);
    })?;
    assert_eq!(callbacks, [0]);
    b.check_generation(8)?;
    b.check_icon(0, 1)?;
    assert_eq!(b.anchor("span", Some("甲乙"))?["endUtf16"], 2);
    Ok(())
}

#[test]
fn unproven_markers_and_split_surrogates_abort_the_whole_generation() -> Result<()> {
    for (old, offset) in [("𠮷※※乙", 2), ("※𠮷乙", 2), ("𠮷※乙", 1)] {
        let b = Book::open(&format!("<p>𠮷{ICON}乙</p>{NOTE}"))?;
        b.legacy(old)?;
        b.mark(
            "point",
            "note",
            json!({"chapterIndex":0,"paragraphIndex":0,"offsetUtf16":offset}),
            None,
        )?;
        let mut committed = Vec::new();
        let result = upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, None, |i| {
            committed.push(i)
        });
        assert!(result.is_err());
        assert!(committed.is_empty());
        assert_eq!(b.paragraphs()?[0], old);
        assert_eq!(b.anchor("point", None)?["offsetUtf16"], offset);
        assert!(b.p.db.query_row(
            "SELECT semantic_generation=7 AND semantic_version=1
             AND (SELECT content_version FROM spine_items)=3
             AND (SELECT json_extract(manifest,'$._inline') FROM publisher_books)=3
             AND (SELECT json_extract(manifest,'$._classifier') FROM publisher_books)=0
             AND (SELECT digest FROM publisher_chapters)='inline3:old'
             AND NOT EXISTS(SELECT 1 FROM pending_fts_index) FROM local_books",
            [],
            |r| r.get::<_, bool>(0)
        )?);
    }
    Ok(())
}
