//! EPUB note targets and published layout as read back from the installed schema.
use anyhow::Result;
use ps_db::Partition;
use ps_importer::{Mode, import};
use serde_json::Value;
use std::{fs::File, io::Write};
use zip::{ZipWriter, write::SimpleFileOptions};

fn publication(
    chapter: &str,
    notes: &str,
    check: impl FnOnce(&Partition, &str) -> Result<()>,
) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("notes.epub");
    let mut zip = ZipWriter::new(File::create(&path)?);
    let options = SimpleFileOptions::default();
    zip.start_file("META-INF/container.xml", options)?;
    zip.write_all(br#"<container><rootfile full-path="book.opf"/></container>"#)?;
    zip.start_file("book.opf", options)?;
    zip.write_all(
        br#"<package><manifest>
        <item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/>
        <item id="n" href="notes.xhtml" media-type="application/xhtml+xml"/>
        </manifest><spine><itemref idref="c"/></spine></package>"#,
    )?;
    for (file, body) in [("chapter.xhtml", chapter), ("notes.xhtml", notes)] {
        zip.start_file(file, options)?;
        write!(
            zip,
            "<html xmlns:epub='http://www.idpf.org/2007/ops'><body>{body}</body></html>"
        )?;
    }
    zip.finish()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let book = import(&mut p, &path, Mode::Link)?;
    check(&p, &book)
}

#[test]
fn empty_anchor_and_numbered_backlink_keep_their_own_paragraph_text() -> Result<()> {
    publication(
        "<p>𠮷甲<a id='r1' epub:type='noteref' href='notes.xhtml#fn1'>[1]</a>\
         乙<a id='r2' epub:type='noteref' href='notes.xhtml#fn2'>[2]</a>丙</p>",
        "<section role='doc-endnotes'>\
         <p><a id='fn1'/><a role='doc-backlink' href='chapter.xhtml#r1'>[1]</a>首<em>条</em>说明</p>\
         <p><a id='fn2' href='chapter.xhtml#r2'><sup>[2]</sup></a>第二条说明</p></section>",
        |p, book| {
            let chapter = ps_db::content::read_chapter_content(&p.db, &format!("{book}-0"))?;
            assert_eq!(chapter.paragraphs, ["𠮷甲[1]乙[2]丙"]);
            let mut stmt = p.db.prepare(
                "SELECT l.label,l.start_utf16,l.end_utf16,d.fragment,d.body_text
                 FROM epub_links l
                 JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
                 LEFT JOIN epub_definitions d USING(book_id,generation,definition_id)
                 WHERE l.book_id=? AND l.channel='annotation' ORDER BY l.ordinal",
            )?;
            let mut rows = stmt.query([book])?;
            for (label, start, fragment, text) in [
                ("[1]", 3, "fn1", "首条说明"),
                ("[2]", 7, "fn2", "第二条说明"),
            ] {
                let row = rows.next()?.expect("missing note link");
                assert_eq!(row.get::<_, String>(0)?, label);
                assert_eq!(row.get::<_, usize>(1)?, start);
                assert_eq!(row.get::<_, usize>(2)?, start + 3);
                assert_eq!(row.get::<_, String>(3)?, fragment);
                assert_eq!(row.get::<_, String>(4)?, text);
            }
            assert!(rows.next()?.is_none());
            Ok(())
        },
    )
}

#[test]
fn repeated_numbers_under_a_notes_heading_keep_distinct_targets() -> Result<()> {
    publication(
        "<p>𠮷甲[3]乙[5]丙</p><h2>注释</h2><p>[3] 注三</p><p>[5] 重复</p><p>[5] 歧义</p>",
        "",
        |p, book| {
            let mut stmt = p.db.prepare(
                "SELECT l.start_utf16,coalesce(json_extract(c.value,'$.paragraphIndex'),l.target_paragraph),
                        coalesce(json_extract(c.value,'$.body'),d.body_text)
                 FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
                 LEFT JOIN json_each(l.candidates_json) c
                 WHERE l.book_id=? AND l.channel='annotation' ORDER BY l.ordinal,c.key",
            )?;
            let rows = stmt
                .query_map([book], |row| {
                    Ok((
                        row.get::<_, usize>(0)?,
                        row.get::<_, usize>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            assert_eq!(
                rows,
                [
                    (3, 2, "注三".into()),
                    (7, 3, "重复".into()),
                    (7, 4, "歧义".into())
                ]
            );
            Ok(())
        },
    )
}

#[test]
fn missing_fragment_never_borrows_the_same_id_from_the_source_chapter() -> Result<()> {
    publication(
        "<p>原文<a role='doc-noteref' href='notes.xhtml#fn7'>[7]</a>保留</p>\
         <p id='fn7'>同号但无关的正文</p>",
        "<section role='doc-endnotes'><p id='fn8'>相邻的另一条注</p></section>",
        |p, book| {
            let chapter = ps_db::content::read_chapter_content(&p.db, &format!("{book}-0"))?;
            assert_eq!(chapter.paragraphs[0], "原文[7]保留");
            assert!(p.db.query_row(
                "SELECT count(*)=1 FROM epub_links l JOIN epub_definitions d
                 USING(book_id,generation,definition_id)
                 WHERE l.book_id=? AND l.channel='annotation' AND l.label='[7]'
                   AND l.target_document_key='notes.xhtml' AND l.target_fragment='fn7'
                   AND l.preview_kind='unavailable' AND d.body_text=''
                   AND l.target_chapter IS NULL AND l.target_paragraph IS NULL
                   AND l.target_offset_utf16 IS NULL AND l.target_occurrence IS NULL",
                [book],
                |r| r.get::<_, bool>(0),
            )?);
            Ok(())
        },
    )
}

#[test]
fn long_note_keeps_unicode_and_paragraphs_past_the_old_limit() -> Result<()> {
    let first = format!("{}𠮷界", "注".repeat(16_383));
    let tail = "末段仍能完整阅读。";
    publication(
        "<p>正文<a epub:type='noteref' href='notes.xhtml#fn1'>[1]</a></p>",
        &format!("<aside role='doc-footnote' id='fn1'><p>{first}</p><p>{tail}</p></aside>"),
        |p, book| {
            let (body, truncated): (String, bool) = p.db.query_row(
                "SELECT d.body_text,d.truncated FROM epub_links l
                 JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
                 JOIN epub_definitions d USING(book_id,generation,definition_id)
                 WHERE l.book_id=? AND l.label='[1]' AND l.channel='annotation'",
                [book],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let expected = format!("{first}\n\n{tail}");
            assert!(!truncated);
            assert_eq!(body.chars().count(), expected.chars().count());
            assert!(
                body == expected,
                "note text changed across the 16,384 boundary"
            );
            Ok(())
        },
    )
}

fn presentation(p: &Partition, book: &str) -> Result<(Value, Value)> {
    let (layout, manifest): (String, String) = p.db.query_row(
        "SELECT c.presentation,b.manifest FROM publisher_chapters c
         JOIN spine_items s ON s.id=c.spine_id JOIN publisher_books b ON b.book_id=s.book_id
         WHERE s.book_id=? AND s.ordinal=0",
        [book],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok((
        serde_json::from_str(&layout)?,
        serde_json::from_str(&manifest)?,
    ))
}

#[test]
fn chapter_end_aside_is_separate_from_prose_and_keeps_its_source_range() -> Result<()> {
    let source = "<p>正文<a id='ref' role='doc-noteref' href='#fn1'>[1]</a>照常续读</p>\
         <p>本章最后一句。</p>\
         <aside id='fn1' role='doc-footnote' style='border:3px double'>\
         <div class='box' style='border:1px solid'><p>独立注释</p><p>注释续段</p></div></aside>";
    let prose = ps_reader_host::illustrated_lines(source);
    assert_eq!(
        prose,
        [
            ("正文[1]照常续读".into(), None),
            ("本章最后一句。".into(), None)
        ]
    );
    publication(source, "", |p, book| {
        // The persisted layout separates note rows without moving existing locators.
        let chapter = ps_db::content::read_chapter_content(&p.db, &format!("{book}-0"))?;
        assert_eq!(
            chapter.paragraphs,
            ["正文[1]照常续读", "本章最后一句。", "独立注释", "注释续段"]
        );
        let (layout, manifest) = presentation(p, book)?;
        let groups = layout["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        let notes = &groups[0];
        assert_eq!(notes["kind"], "notes");
        assert_eq!(notes["start"], 2);
        assert_eq!(notes["endExclusive"], 4);
        assert!(notes["id"].is_string());
        let style = &manifest["styles"][notes["styleId"].as_str().unwrap()];
        assert_eq!(
            style["borderTop"],
            serde_json::json!({"width":1,"style":"solid"})
        );
        for side in ["borderBottom", "borderLeft", "borderRight"] {
            assert!(style[side].is_null());
        }
        for index in ["0", "1"] {
            assert!(layout["paragraphs"][index]["groupId"].is_null());
        }
        for index in ["2", "3"] {
            let row = &layout["paragraphs"][index];
            assert_eq!(row["groupId"], notes["id"]);
            assert_eq!(row["role"], "footnote");
        }
        assert!(p.db.query_row(
            "SELECT count(*)=1 FROM epub_links l
                 JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
                 JOIN epub_definitions d USING(book_id,generation,definition_id)
                 WHERE l.book_id=?1 AND l.channel='annotation' AND l.label='[1]'
                   AND l.paragraph_index=0 AND l.start_utf16=2 AND l.end_utf16=5
                   AND l.target_paragraph=2 AND d.fragment='fn1' AND d.body_text=?2",
            [book, "独立注释\n\n注释续段"],
            |r| r.get::<_, bool>(0),
        )?);
        Ok(())
    })
}

#[test]
fn nested_frames_publish_one_border_without_absorbing_the_next_paragraph() -> Result<()> {
    publication(
        "<div class='callout' style='border:1px solid'><div class='box' style='border:2px solid;font-style:italic'>\
         <p>框内甲</p><p>框内乙</p></div></div><p>框外正文</p>",
        "",
        |p, book| {
            let (layout, manifest) = presentation(p, book)?;
            let groups = layout["groups"].as_array().unwrap();
            assert_eq!(groups.len(), 1);
            let frame = &groups[0];
            assert_eq!(frame["kind"], "callout");
            assert_eq!(frame["start"], 0);
            assert_eq!(frame["endExclusive"], 2);
            let styles = &manifest["styles"];
            let outer = &styles[frame["styleId"].as_str().unwrap()];
            for edge in ["borderTop", "borderRight", "borderBottom", "borderLeft"] {
                assert_eq!(outer[edge]["width"], 1.);
                assert_eq!(outer[edge]["style"], "solid");
            }
            for index in ["0", "1"] {
                let row = &layout["paragraphs"][index];
                assert_eq!(row["groupId"], frame["id"]);
                let style = &styles[row["styleId"].as_str().unwrap()];
                assert_eq!(style["fontStyle"], "italic");
                assert!(
                    style
                        .as_object()
                        .unwrap()
                        .keys()
                        .all(|k| !k.starts_with("border"))
                );
            }
            assert!(layout["paragraphs"]["2"]["groupId"].is_null());
            Ok(())
        },
    )
}
