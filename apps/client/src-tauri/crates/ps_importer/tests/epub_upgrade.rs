use anyhow::Result;
use ps_db::Partition;
use ps_importer::{
    EPUB_CONTENT_VERSION, EPUB_SEMANTIC_VERSION, EpubUpgrade, Mode, import,
    upgrade_epub_prioritized,
};
use rusqlite::params;
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Cursor, Write},
    path::Path,
};
use zip::{ZipWriter, write::SimpleFileOptions};

fn raster(transparent: bool) -> Result<Vec<u8>> {
    let mut pixels = image::RgbaImage::from_pixel(
        192,
        160,
        if transparent {
            image::Rgba([98, 12, 240, 0])
        } else {
            image::Rgba([249, 242, 223, 255])
        },
    );
    for y in 8..150 {
        for x in 80..112 {
            pixels.put_pixel(x, y, image::Rgba([14, 14, 14, 255]));
        }
        pixels.put_pixel(112, y, image::Rgba([0, 0, 0, 110]));
    }
    let mut data = Cursor::new(vec![]);
    if transparent {
        pixels.write_to(&mut data, image::ImageFormat::Png)?;
    } else {
        image::DynamicImage::ImageRgba8(pixels)
            .to_rgb8()
            .write_to(&mut data, image::ImageFormat::Jpeg)?;
    }
    Ok(data.into_inner())
}

fn book(path: &Path, body: &str) -> Result<()> {
    let mut z = ZipWriter::new(File::create(path)?);
    let opt = SimpleFileOptions::default();
    z.start_file("book.opf", opt)?;
    z.write_all(br#"<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/><item id="g" href="g.png" media-type="image/png"/><item id="n" href="notes.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>"#)?;
    z.start_file("a.xhtml", opt)?;
    z.write_all(b"<html><body><p>opening</p></body></html>")?;
    z.start_file("b.xhtml", opt)?;
    write!(
        z,
        "<html xmlns:epub='http://www.idpf.org/2007/ops'><body>{body}</body></html>"
    )?;
    z.start_file("notes.xhtml", opt)?;
    z.write_all(b"<html><body><p id='a2'>cross file</p></body></html>")?;
    z.start_file("g.png", opt)?;
    z.write_all(&raster(true)?)?;
    z.finish()?;
    Ok(())
}
#[test]
fn transparent_edges_and_cream_paper_masks() -> Result<()> {
    for transparent in [true, false] {
        let mask =
            image::load_from_memory(&ps_importer::glyph_mask(&raster(transparent)?)?)?.to_rgba8();
        assert!(mask[(0, 0)][3] < 5);
        assert!(mask[(90, 90)][3] > 230);
        if transparent {
            assert_eq!(mask[(112, 90)][3], 110);
        }
    }
    Ok(())
}
#[test]
fn prioritized_upgrade_yields_writer_and_moves_user_data_atomically() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let path = dir.path().join("old.epub");
    book(
        &path,
        "<p>𠮷大笑，<img src='g.png'/>下驴来</p><p>流得<img src='g.png'/><img src='g.png'/>的响</p><p><img src='g.png'/>。句首</p><p><img src='g.png'/></p><p>图后</p>",
    )?;
    let id = import(&mut p, &path, Mode::Link)?;
    let spine = format!("{id}-1");
    let count = || {
        p.db.query_row(
            "SELECT count(*) FROM spine_image_slots WHERE kind='glyph' AND offset_utf16 IN (0,2,5)",
            [],
            |r| r.get::<_, usize>(0),
        )
    };
    assert_eq!(count()?, 4);
    let old = [
        "𠮷大笑，",
        "",
        "下驴来",
        "流得",
        "",
        "",
        "的响",
        "",
        "。句首",
        "",
        "图后",
    ];
    p.db.execute(
        "UPDATE spine_items SET paragraphs_json=? WHERE id=?",
        params![serde_json::to_string(&old)?, spine],
    )?;
    p.db.execute_batch("UPDATE spine_items SET content_version=0;DELETE FROM spine_image_slots;DELETE FROM pending_fts_index;")?;
    p.db.execute("INSERT INTO marks(id,book_id,kind,locator_json,quote,note,updated_at) VALUES('m',?,'highlight',?,'驴来','kept',42)",params![id,json!({"chapterIndex":1,"chapterKey":"b.xhtml","paragraphIndex":2,"startUtf16":1,"endUtf16":3}).to_string()])?;
    p.db.execute(
        "INSERT INTO bookmarks VALUES('rb:6:1:keep',?,1,'b.xhtml','book','的响',1)",
        [&id],
    )?;
    p.db.execute(
        "INSERT INTO bookmarks VALUES('rb:9:0:picture',?,1,'b.xhtml','book','图',1)",
        [&id],
    )?;
    p.save_locator(
        &id,
        &ps_db::TextLocator {
            chapter_index: 1,
            chapter_key: "b.xhtml".into(),
            paragraph_index: 6,
            offset_utf16: 1,
        },
        Some(82.0),
    )?;
    // Abort at publication, after the old text and user coordinates have been rewritten.
    p.db.execute_batch(
        "CREATE TEMP TRIGGER fail_after_reflow AFTER UPDATE OF semantic_generation ON local_books
         WHEN EXISTS (SELECT 1 FROM marks WHERE id='m' AND json_extract(locator_json,'$.startUtf16')=6)
          AND EXISTS (SELECT 1 FROM preferences WHERE key='bookmark.locator:rb:6:1:keep')
          AND EXISTS (SELECT 1 FROM reading_progress WHERE json_extract(current_locator,'$.paragraphIndex')=1)
         BEGIN SELECT RAISE(ABORT,'failed after reflow'); END;",
    )?;
    let mut callbacks = Vec::new();
    let failure = upgrade_epub_prioritized(&p, &id, &mut File::open(&path)?, Some(1), |index| {
        callbacks.push(index);
    })
    .unwrap_err();
    assert!(
        format!("{failure:#}").contains("failed after reflow"),
        "{failure:#}"
    );
    assert!(callbacks.is_empty());
    assert!(p.db.is_autocommit());
    assert_eq!(
        ps_db::content::read_chapter_content(&p.db, &spine)?.paragraphs,
        old
    );
    assert_eq!(count()?, 0);
    assert!(p.db.query_row(
        "SELECT (SELECT count(*) FROM spine_items WHERE content_version=0)=2
           AND (SELECT count(*) FROM bookmarks)=2
           AND NOT EXISTS(SELECT 1 FROM preferences WHERE key LIKE 'bookmark.locator:%')
           AND NOT EXISTS(SELECT 1 FROM pending_fts_index)
           AND EXISTS(SELECT 1 FROM marks WHERE id='m' AND note='kept' AND quote='驴来'
               AND json_extract(locator_json,'$.paragraphIndex')=2
               AND json_extract(locator_json,'$.startUtf16')=1
               AND json_extract(locator_json,'$.endUtf16')=3)
           AND json_extract(current_locator,'$.paragraphIndex')=6
           AND json_extract(current_locator,'$.offsetUtf16')=1
           AND json_extract(furthest_locator,'$.paragraphIndex')=6
           AND furthest_offset=? FROM reading_progress",
        [ps_db::pack_locator_offset(6, 1)],
        |r| r.get::<_, bool>(0),
    )?);
    p.db.execute_batch("DROP TRIGGER fail_after_reflow;")?;
    let other = Partition::attach_worker(dir.path(), "device")?;
    other.db.busy_timeout(std::time::Duration::ZERO)?;
    let mut order = vec![];
    upgrade_epub_prioritized(&p, &id, &mut File::open(&path)?, Some(1), |index| {
        order.push(index);
        assert!(p.db.is_autocommit());
        other
            .db
            .execute("UPDATE marks SET color='red' WHERE id='m'", [])
            .unwrap();
        if index == 1 {
            assert_eq!(
                other
                    .db
                    .query_row(
                        "SELECT content_version FROM spine_items WHERE ordinal=0",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                EPUB_CONTENT_VERSION // Even the first notification sees the complete generation.
            );
        }
    })?;
    assert_eq!(order, [1, 0]);
    assert_eq!(count()?, 4);
    assert_eq!(
        ps_db::content::read_chapter_content(&p.db, &spine)?.paragraphs,
        ["𠮷大笑，下驴来", "流得的响", "。句首", "", "图后"]
    );
    let read = |sql: &str| -> Result<Value> {
        Ok(serde_json::from_str(
            &p.db.query_row(sql, [], |r| r.get::<_, String>(0))?,
        )?)
    };
    let image =
        read("SELECT value_json FROM preferences WHERE key='bookmark.locator:rb:9:0:picture'")?;
    assert_eq!(image["paragraphIndex"], 3);
    assert_eq!(image["offsetUtf16"], 0);
    let mark = read(
        "SELECT locator_json FROM marks WHERE id='m' AND note='kept' AND color='red' AND updated_at=42 AND quote='驴来'",
    )?;
    assert_eq!(mark["paragraphIndex"], 0);
    assert_eq!(mark["startUtf16"], 6);
    assert_eq!(mark["endUtf16"], 8);
    for query in [
        "SELECT value_json FROM preferences WHERE key='bookmark.locator:rb:6:1:keep'",
        "SELECT current_locator FROM reading_progress",
        "SELECT furthest_locator FROM reading_progress",
    ] {
        let point = read(query)?;
        assert_eq!(point["paragraphIndex"], 1);
        assert_eq!(point["offsetUtf16"], 3);
    }
    assert_eq!(
        p.db.query_row("SELECT furthest_offset FROM reading_progress", [], |r| r
            .get::<_, i64>(0))?,
        ps_db::pack_locator_offset(1, 3)
    );
    assert_eq!(p.db.execute("DELETE FROM pending_fts_index", [])?, 1);
    upgrade_epub_prioritized(&p, &id, &mut File::open(&path)?, None, |_| {})?;
    assert_eq!(p.db.execute("DELETE FROM pending_fts_index", [])?, 0);
    Ok(())
}

#[test]
fn missing_source_preserves_the_old_generation_until_a_single_successful_repair() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("linked.epub");
    let mut p = Partition::open(root.path(), "device")?;
    book(
        &path,
        "<p>前<a role='doc-noteref' href='notes.xhtml#a2'>[1]</a>后</p>",
    )?;
    let id = import(&mut p, &path, Mode::Link)?;
    let generation = || {
        p.db.query_row(
            "SELECT semantic_generation FROM local_books WHERE id=?",
            [&id],
            |r| r.get::<_, i64>(0),
        )
    };
    let before = generation()?;
    p.db.execute_batch(
        "UPDATE local_books SET semantic_version=2;
         UPDATE epub_definitions SET body_text='旧注';
         DELETE FROM pending_fts_index;",
    )?;
    assert!(EpubUpgrade::needed(&p.db, &id)?);
    let note = || {
        p.db.query_row(
            "SELECT d.body_text FROM epub_definitions d
             JOIN local_books b ON b.id=d.book_id AND b.semantic_generation=d.generation
             WHERE d.book_id=? AND d.fragment='a2'",
            [&id],
            |r| r.get::<_, String>(0),
        )
    };
    for _ in 0..2 {
        assert_eq!(
            EpubUpgrade::run(&p, &id, None, None, |_| panic!("no source to publish"))?,
            EpubUpgrade::SourceRequired,
        );
        assert_eq!(generation()?, before);
        assert_eq!(note()?, "旧注");
        assert_eq!(
            ps_db::content::read_chapter_content(&p.db, &format!("{id}-1"))?.paragraphs,
            ["前[1]后"]
        );
        assert!(p.db.query_row(
            "SELECT count(*)=1 FROM jobs WHERE root_ref=? AND phase='source_required'",
            [&id],
            |r| r.get::<_, bool>(0),
        )?);
    }
    assert_eq!(
        EpubUpgrade::run(&p, &id, Some(&mut File::open(&path)?), None, |_| {})?,
        EpubUpgrade::Upgraded,
    );
    assert_eq!(note()?, "cross file");
    assert!(!EpubUpgrade::needed(&p.db, &id)?);
    assert_eq!(
        EpubUpgrade::run(&p, &id, None, None, |_| panic!("already current"))?,
        EpubUpgrade::Current,
    );
    assert_eq!(generation()?, before + 1);
    assert!(p.db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM jobs WHERE root_ref=? AND phase='source_required')
             AND NOT EXISTS(SELECT 1 FROM pending_fts_index)",
        [&id],
        |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn linked_and_numbered_references_with_utf16_and_semantic_markup() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let path = dir.path().join("notes.epub");
    book(&path,"<div epub:type='epigraph'><p>题记</p></div><div class='pic-note'>图说</div><p>𠮷天下从此定矣。”(2)甲（注3）乙<sup>④</sup>丙(1012—1077)丁[5]戊<sup>6</sup>末〔7〕</p>
    <p><a role='doc-noteref' href='notes.xhtml#a2'>（1）</a><a href='#p12'>(注8)</a></p><p id='p12'>本地</p>
    <ol class='notes' start='6'><li>列表说明</li></ol><aside>④注四</aside><p>（2）注二</p><p>(3)注三</p><p>[5]重复</p><p>[5]歧义</p><p>〔7〕注七</p>")?;
    let id = import(&mut p, &path, Mode::Link)?;
    let ch = ps_db::content::read_chapter_content(&p.db, &format!("{id}-1"))?;
    let html = ch.html.unwrap();
    assert!(
        html.contains("epigraph") && html.contains("pic-note"),
        "{html}"
    );
    let mut stmt = p.db.prepare(
        "SELECT label,body_text,paragraph_index,start_utf16,end_utf16
         FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
         ORDER BY paragraph_index,start_utf16,l.ordinal",
    )?;
    let mut rows = stmt.query([])?;
    let mut labels = vec![];
    while let Some(row) = rows.next()? {
        let label: String = row.get(0)?;
        let units = ch.paragraphs[row.get::<_, usize>(2)?]
            .encode_utf16()
            .collect::<Vec<_>>();
        assert_eq!(
            String::from_utf16(&units[row.get::<_, usize>(3)?..row.get::<_, usize>(4)?])?,
            label
        );
        labels.push((label, row.get::<_, String>(1)?));
    }
    assert_eq!(
        labels,
        [
            ("(2)", "注二"),
            ("（注3）", "注三"),
            ("④", "注四"),
            ("[5]", "重复"),
            ("6", "列表说明"),
            ("〔7〕", "注七"),
            ("（1）", "cross file"),
            ("(注8)", "本地")
        ]
        .map(|(a, b)| (a.into(), b.into()))
    );
    assert!(p.db.query_row(
        "SELECT count(*)=1 AND json_array_length(candidates_json)=2
           AND json_extract(candidates_json,'$[0].body')='重复'
           AND json_extract(candidates_json,'$[1].body')='歧义'
           AND json_extract(candidates_json,'$[0].paragraphIndex')<>json_extract(candidates_json,'$[1].paragraphIndex')
           AND (SELECT count(*) FROM epub_definition_ranges r WHERE r.book_id=l.book_id
             AND r.generation=l.generation AND r.definition_id=l.definition_id AND NOT hide_eligible)=2
         FROM epub_links l WHERE label='[5]' AND channel='annotation' AND target_chapter=1",
        [],
        |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}

#[test]
fn upgrade_replaces_twenty_false_notes_and_rolls_back_failed_publication() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("toc.epub");
    let mut p = Partition::open(root.path(), "device")?;
    let mut body = String::from("<h1>目錄</h1>");
    for i in 1..=20 {
        body.push_str(&format!(
            "<p><a epub:type='noteref' href='a.xhtml'>{i}</a></p>"
        ));
    }
    body.push_str("<p><a href='a.xhtml'>第一章</a></p>");
    book(&path, &body)?;
    let id = import(&mut p, &path, Mode::Link)?;
    p.db.execute_batch("DELETE FROM epub_links;
 UPDATE local_books SET semantic_version=0,semantic_generation=7;
 UPDATE spine_items SET title='old',title_meta_json=NULL,content_version=2;
 UPDATE publisher_chapters SET digest='inline2:old';
 INSERT INTO epub_index_entries(book_id,generation,entry_id,chapter_index,term)
 SELECT id,7,'old',1,'old term' FROM local_books;
 WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<20)
 INSERT INTO epub_notes(spine_id,book_id,chapter_index,paragraph_index,ordinal,label,body_text,start_utf16,end_utf16)
 SELECT id,book_id,ordinal,i,0,i,'bad',0,1 FROM spine_items,seq WHERE ordinal=1;
 CREATE TRIGGER fail_publish BEFORE UPDATE OF semantic_generation ON local_books BEGIN SELECT RAISE(ABORT,'test');END;")?;
    assert!(ps_importer::upgrade_epub(&p, &id, &mut File::open(&path)?).is_err());
    assert!(p.db.query_row("SELECT count(*)=2 AND (SELECT count(*) FROM epub_notes)=20 FROM spine_items WHERE title='old' AND content_version=2 AND title_meta_json IS NULL",[],|r|r.get::<_,bool>(0))?);
    assert!(p.db.query_row(
        "SELECT semantic_generation=7 AND semantic_version=0
         AND (SELECT count(*) FROM epub_index_entries WHERE generation=7)=1
         AND (SELECT count(*) FROM publisher_chapters WHERE digest='inline2:old')=2
         FROM local_books WHERE id=?",
        [&id],
        |r| r.get::<_, bool>(0),
    )?);
    p.db.execute_batch("DROP TRIGGER fail_publish;")?;
    ps_importer::upgrade_epub(&p, &id, &mut File::open(&path)?)?;
    assert!(p.db.query_row(
        "SELECT semantic_version=?1 AND semantic_generation=8
           AND NOT EXISTS(SELECT 1 FROM epub_notes) AND NOT EXISTS(SELECT 1 FROM epub_definitions)
           AND NOT EXISTS(SELECT 1 FROM epub_index_entries WHERE generation<>8)
           AND (SELECT json_extract(manifest,'$._inline') FROM publisher_books)=?2
           AND (SELECT count(*) FROM epub_links WHERE channel='navigation' AND generation=8 AND kind='toc')=21
           AND (SELECT count(*) FROM spine_items s JOIN publisher_chapters c ON c.spine_id=s.id
                AND c.digest='inline'||?2||':'||s.content_digest WHERE content_version=?2
                AND title=json_extract(title_meta_json,'$.navigationTitle') AND title!='old')=2
         FROM local_books",
        [EPUB_SEMANTIC_VERSION, EPUB_CONTENT_VERSION],
        |r| r.get::<_, bool>(0),
    )?);
    Ok(())
}
