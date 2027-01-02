//! Exercise the installed migration and the publication transaction together.
use anyhow::Result;
use ps_db::Partition;
use ps_importer::{Mode, import};
use rusqlite::params;
use serde_json::Value;
use std::{fs::File, io::Write};
use zip::{ZipWriter, write::SimpleFileOptions};

fn publication(
    index: &str,
    content: &str,
    check: impl FnOnce(&Partition, &str) -> Result<()>,
) -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut p = Partition::open(root.path(), "device")?;
    let path = root.path().join("labels.epub");
    let mut zip = ZipWriter::new(File::create(&path)?);
    let options = SimpleFileOptions::default();
    for (name, xml) in [
        (
            "META-INF/container.xml",
            r#"<container><rootfile full-path="book.opf"/></container>"#,
        ),
        (
            "book.opf",
            r#"<package><manifest>
            <item id="i" href="index.xhtml" media-type="application/xhtml+xml"/>
            <item id="b" href="b.xhtml" media-type="application/xhtml+xml"/>
            <item id="pic" href="pic.png" media-type="image/png"/>
            </manifest><spine><itemref idref="i"/><itemref idref="b"/></spine></package>"#,
        ),
    ] {
        zip.start_file(name, options)?;
        zip.write_all(xml.as_bytes())?;
    }
    zip.start_file("index.xhtml", options)?;
    write!(
        zip,
        "<html><body class='index'><h1>索引</h1>{index}</body></html>"
    )?;
    zip.start_file("b.xhtml", options)?;
    write!(zip, "<html><body>{content}</body></html>")?;
    zip.start_file("pic.png", options)?;
    let mut png = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(16, 16, image::Rgba([1, 2, 3, 255]))
        .write_to(&mut png, image::ImageFormat::Png)?;
    zip.write_all(png.get_ref())?;
    zip.finish()?;
    let book = import(&mut p, &path, Mode::Link)?;
    check(&p, &book)
}

#[test]
fn embedded_chapter_links_keep_navigation_and_both_note_sources() -> Result<()> {
    for count in [2usize, 3, 4] {
        let root = tempfile::tempdir()?;
        let mut p = Partition::open(root.path(), "device")?;
        let path = root.path().join("mixed.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        let options = SimpleFileOptions::default();
        zip.start_file("META-INF/container.xml", options)?;
        zip.write_all(br#"<container><rootfile full-path="book.opf"/></container>"#)?;
        zip.start_file("book.opf", options)?;
        let mut spine = String::from("<itemref idref='a'/>");
        let mut links = String::new();
        write!(
            zip,
            "<package><manifest>
            <item id='a' href='a.xhtml' media-type='application/xhtml+xml'/>
            <item id='notes' href='notes.xhtml' media-type='application/xhtml+xml'/>"
        )?;
        for n in 1..=4 {
            write!(
                zip,
                "<item id='c{n}' href='c{n}.xhtml' media-type='application/xhtml+xml'/>"
            )?;
            spine.push_str(&format!("<itemref idref='c{n}'/>"));
            if n <= count {
                links.push_str(&format!("<a href='c{n}.xhtml'>第{n}章</a>"));
            }
        }
        write!(zip, "</manifest><spine>{spine}</spine></package>")?;
        zip.start_file("a.xhtml", options)?;
        write!(zip, "<html><body><p>正文<sup>4</sup>与<a role='doc-noteref' href='notes.xhtml#n5'>[5]</a></p>
            <div class='links'>{links}</div><h2>注释</h2><p>⁴ 四注正文</p></body></html>")?;
        zip.start_file("notes.xhtml", options)?;
        write!(zip, "<html><body><p id='n5'>[5] 五注正文</p></body></html>")?;
        for n in 1..=4 {
            zip.start_file(format!("c{n}.xhtml"), options)?;
            write!(zip, "<html><body><p>{n}</p></body></html>")?;
        }
        zip.finish()?;
        let book = import(&mut p, &path, Mode::Link)?;
        let mut stmt = p.db.prepare(
            "SELECT l.label,l.channel,l.kind,l.target_chapter,l.definition_id,d.body_text
             FROM epub_links l JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
             LEFT JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
               AND d.definition_id=l.definition_id
             WHERE l.book_id=? AND l.chapter_index=0 ORDER BY l.ordinal"
        )?;
        let mut rows = stmt.query([&book])?;
        for (label, text) in [("4", "四注正文"), ("[5]", "五注正文")] {
            let row = rows.next()?.unwrap();
            assert_eq!(row.get::<_, String>(0)?, label);
            assert_eq!(row.get::<_, String>(1)?, "annotation");
            assert!(row.get::<_, String>(5)?.contains(text));
        }
        for n in 1..=count {
            let row = rows.next()?.unwrap();
            assert_eq!(row.get::<_, String>(0)?, format!("第{n}章"));
            assert_eq!(row.get::<_, String>(1)?, "navigation", "count={count}");
            assert_eq!(row.get::<_, String>(2)?, "chapter_nav");
            assert_eq!(row.get::<_, usize>(3)?, n);
            assert!(row.get::<_, Option<String>>(4)?.is_none());
            assert!(row.get::<_, Option<String>>(5)?.is_none());
        }
        assert!(rows.next()?.is_none());
    }
    Ok(())
}

#[test]
fn printed_range_round_trips_v5_offsets_and_distinct_terms() -> Result<()> {
    publication(
        "<p>𠮷词条 102–105，105</p><p>𠮷词条 105</p>",
        "<p>𠮷<span id='page102'/>甲页</p><p id='page103'>乙页</p>
         <p id='page104'>丙页</p><p id='page105'>丁页</p>",
        |p, book| {
            let mut stmt = p.db.prepare(
                "SELECT i.printed_label,i.source_start_utf16,i.source_end_utf16,
                        i.target_offset_utf16,i.target_occurrence,i.context_excerpt,i.is_range_end,
                        l.candidates_json,l.paragraph_index,l.channel,i.term
                 FROM epub_index_entries i JOIN epub_links l
                   ON i.book_id=l.book_id AND i.generation=l.generation AND i.entry_id=l.link_id
                 JOIN local_books b ON b.id=i.book_id AND b.semantic_generation=i.generation
                 WHERE i.book_id=? AND i.chapter_index=0 ORDER BY l.ordinal",
            )?;
            let mut rows = stmt.query([book])?;
            let first = rows.next()?.unwrap();
            assert_eq!(first.get::<_, String>(0)?, "102–105");
            assert_eq!(first.get::<_, usize>(1)?, 5);
            assert_eq!(first.get::<_, usize>(2)?, 12);
            assert_eq!(first.get::<_, usize>(3)?, 2);
            assert_eq!(first.get::<_, Option<usize>>(4)?, None);
            assert_eq!(first.get::<_, String>(5)?, "甲页");
            assert!(first.get::<_, bool>(6)?);
            let choices: Value = serde_json::from_str(&first.get::<_, String>(7)?)?;
            assert_eq!(choices.as_array().unwrap().len(), 4);
            for (i, page) in ["102", "103", "104", "105"].iter().enumerate() {
                assert_eq!(choices[i]["printedPageLabel"], *page);
            }
            let paragraph = first.get::<_, usize>(8)?;
            assert_eq!(first.get::<_, String>(9)?, "annotation");
            assert_eq!(first.get::<_, String>(10)?, "𠮷词条");
            for expected in [paragraph, paragraph + 1] {
                let next = rows.next()?.unwrap();
                assert_eq!(next.get::<_, String>(0)?, "105");
                assert_eq!(next.get::<_, usize>(8)?, expected);
                assert!(!next.get::<_, bool>(6)?);
            }
            assert!(rows.next()?.is_none());
            Ok(())
        },
    )
}

#[test]
fn see_also_missing_and_restarted_labels_have_no_guessed_location() -> Result<()> {
    publication(
        "<p>甲 另见 乙</p><p>子项 12，12</p><p>子项 999</p>",
        "<p id='page12'>卷一</p><p><span role='doc-pagebreak' title='12'/>卷二</p>",
        |p, book| {
            let (total, see, ambiguous, missing): (usize, usize, usize, usize) = p.db.query_row(
                "SELECT count(*),sum(i.printed_label IS NULL AND i.context_excerpt='另见 乙'),
                    sum(i.printed_label='12' AND json_array_length(l.candidates_json)=2),
                    sum(i.printed_label='999' AND l.preview_kind='unavailable')
                 FROM epub_index_entries i JOIN epub_links l
                   ON i.book_id=l.book_id AND i.generation=l.generation AND i.entry_id=l.link_id
                 WHERE i.book_id=? AND i.target_chapter IS NULL AND i.target_paragraph IS NULL
                   AND i.target_offset_utf16 IS NULL AND i.target_occurrence IS NULL",
                [book],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )?;
            assert_eq!((total, see, ambiguous, missing), (4, 1, 2, 1));
            // The two printed 12s point at different paragraphs. Neither may
            // silently replace the other or provide an excerpt for page 999.
            let mut stmt = p.db.prepare(
                "SELECT i.printed_label,i.context_excerpt,d.body_text,l.candidates_json
                 FROM epub_index_entries i
                 JOIN epub_links l ON i.book_id=l.book_id AND i.generation=l.generation
                                  AND i.entry_id=l.link_id
                 JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
                                        AND d.definition_id=l.definition_id
                 WHERE i.book_id=? AND i.printed_label IS NOT NULL ORDER BY l.ordinal",
            )?;
            let mut rows = stmt.query([book])?;
            for label in ["12", "12", "999"] {
                let row = rows.next()?.expect("missing printed reference");
                assert_eq!(row.get::<_, String>(0)?, label);
                let candidates: Value = serde_json::from_str(&row.get::<_, String>(3)?)?;
                if label == "999" {
                    assert!(row.get::<_, Option<String>>(1)?.is_none());
                    assert_eq!(row.get::<_, String>(2)?, "");
                    assert_eq!(candidates[0]["type"], "unavailable");
                    assert_eq!(candidates[0]["searchHint"], "子项");
                    assert!(candidates[0].get("excerpt").is_none());
                    assert!(candidates[0].get("body").is_none());
                } else {
                    for (paragraph, excerpt) in ["卷一", "卷二"].into_iter().enumerate() {
                        let candidate = &candidates[paragraph];
                        assert_eq!(candidate["chapterKey"], "b.xhtml");
                        assert_eq!(candidate["paragraphIndex"], paragraph);
                        assert_eq!(candidate["excerpt"], excerpt);
                    }
                }
            }
            assert!(rows.next()?.is_none());
            Ok(())
        },
    )
}

#[test]
fn hidden_prefix_late_marker_and_picture_candidates_stay_covered() -> Result<()> {
    let content = format!(
        "<p>[黑幕]<span id='page10'/>隐藏甲</p>
         <p id='page11'>隐藏乙{}[黑幕]</p>
         <p id='dup'>可见</p><figure><img id='dup' src='pic.png' alt='隐藏图'/>
         <figcaption>隐藏丙{}[黑幕]</figcaption></figure>
         <figure><img id='plate' src='pic.png' alt='图二'/><figcaption>说明</figcaption></figure>",
        "长".repeat(330),
        "长".repeat(520)
    );
    publication(
        "<p>前 10</p><p>后 11</p><p>图 <a href='b.xhtml#dup'>12</a></p>
         <p>明 <a href='b.xhtml#plate'>13</a></p>",
        &content,
        |p, book| {
            let mut stmt = p.db.prepare(
                "SELECT i.printed_label,i.context_excerpt,d.has_heimu,d.body_text,
                        l.candidates_json,i.target_occurrence,d.image_alt,d.image_caption
                 FROM epub_index_entries i JOIN epub_links l
                   ON i.book_id=l.book_id AND i.generation=l.generation AND i.entry_id=l.link_id
                 JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation
                    AND d.definition_id=l.definition_id
                 WHERE i.book_id=? ORDER BY l.ordinal",
            )?;
            let mut rows = stmt.query(params![book])?;
            for label in ["10", "11", "12"] {
                let row = rows.next()?.unwrap();
                assert_eq!(row.get::<_, String>(0)?, label);
                assert!(row.get::<_, Option<String>>(1)?.is_none());
                assert!(row.get::<_, bool>(2)?, "label {label}");
                assert!(!row.get::<_, String>(3)?.contains("隐藏"));
                let raw = row.get::<_, String>(4)?;
                assert!(!raw.contains("隐藏"));
                if label == "12" {
                    let candidates: Value = serde_json::from_str(&raw)?;
                    assert_eq!(candidates[1]["occurrence"], 0);
                    assert_eq!(candidates[1]["hasHeimu"], true);
                }
            }
            let visible = rows.next()?.unwrap();
            assert!(!visible.get::<_, bool>(2)?);
            assert_eq!(visible.get::<_, usize>(5)?, 1);
            assert_eq!(visible.get::<_, String>(6)?, "图二");
            assert_eq!(visible.get::<_, String>(7)?, "说明");
            Ok(())
        },
    )
}
