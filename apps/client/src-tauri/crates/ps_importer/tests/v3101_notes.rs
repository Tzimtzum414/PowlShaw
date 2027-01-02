//! E05–E10, E14. Read back what a reader can actually click and hide.
use anyhow::{Context, Result};
use ps_db::{
    DefinitionRangeRow, Partition, content::read_chapter_content, definition_ranges_for_definition,
};
use ps_importer::{Mode, import};
use std::{
    fs::File,
    io::{Cursor, Write},
};
use zip::{ZipWriter, write::SimpleFileOptions};

#[derive(Debug)]
struct Note {
    chapter: usize,
    paragraph: usize,
    start: Option<usize>,
    end: Option<usize>,
    image: Option<usize>,
    link: String,
    definition: String,
    body: String,
    ranges: Vec<DefinitionRangeRow>,
}

struct Book {
    paragraphs: Vec<Vec<String>>,
    notes: Vec<Note>,
}

fn fixture(
    pages: &[&str],
    check: impl FnOnce(&Partition, &str, &Book) -> Result<()>,
) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("notes.epub");
    let mut z = ZipWriter::new(File::create(&path)?);
    let opt = SimpleFileOptions::default();
    let mut manifest = String::new();
    let mut spine = String::new();
    z.start_file("META-INF/container.xml", opt)?;
    write!(z, "<container><rootfile full-path='book.opf'/></container>")?;
    for (i, body) in pages.iter().enumerate() {
        manifest.push_str(&format!(
            "<item id='c{i}' href='c{i}.xhtml' media-type='application/xhtml+xml'/>"
        ));
        spine.push_str(&format!("<itemref idref='c{i}'/>"));
        z.start_file(format!("c{i}.xhtml"), opt)?;
        write!(
            z,
            "<html xmlns:epub='http://www.idpf.org/2007/ops'><body>{body}</body></html>"
        )?;
    }
    if pages.iter().any(|s| s.contains("mark.png")) {
        manifest.push_str("<item id='m' href='mark.png' media-type='image/png'/>");
        let mut png = Cursor::new(Vec::new());
        let icon = image::RgbaImage::from_fn(16, 16, |x, y| {
            image::Rgba([0, 0, 0, if x == y { 255 } else { 0 }])
        });
        icon.write_to(&mut png, image::ImageFormat::Png)?;
        z.start_file("mark.png", opt)?;
        z.write_all(&png.into_inner())?;
    }
    z.start_file("book.opf", opt)?;
    write!(
        z,
        "<package><manifest>{manifest}</manifest><spine>{spine}</spine></package>"
    )?;
    z.finish()?;
    let mut p = Partition::open(dir.path(), "device")?;
    let book = import(&mut p, &path, Mode::Link)?;
    let paragraphs = (0..pages.len())
        .map(|i| Ok(read_chapter_content(&p.db, &format!("{book}-{i}"))?.paragraphs))
        .collect::<Result<Vec<_>>>()?;
    let mut stmt=p.db.prepare(
        "SELECT l.chapter_index,l.paragraph_index,l.start_utf16,l.end_utf16,l.image_occurrence,
                l.link_id,l.definition_id,d.body_text,l.generation
         FROM epub_links l JOIN local_books b ON b.id=l.book_id AND b.semantic_generation=l.generation
         LEFT JOIN epub_definitions d ON d.book_id=l.book_id AND d.generation=l.generation AND d.definition_id=l.definition_id
         WHERE l.book_id=? AND l.channel='annotation'
         ORDER BY l.chapter_index,l.paragraph_index,l.ordinal")?;
    let mut rows = stmt.query([&book])?;
    let mut notes = Vec::new();
    while let Some(r) = rows.next()? {
        let definition: String = r.get(6)?;
        let ranges = definition_ranges_for_definition(&p.db, &book, r.get(8)?, &definition)?;
        notes.push(Note {
            chapter: r.get(0)?,
            paragraph: r.get(1)?,
            start: r.get(2)?,
            end: r.get(3)?,
            image: r.get(4)?,
            link: r.get(5)?,
            definition,
            body: r.get(7)?,
            ranges,
        });
    }
    check(&p, &book, &Book { paragraphs, notes })
}

fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

fn text_at(s: &str, start: usize, end: usize) -> Result<String> {
    let utf16 = s.encode_utf16().collect::<Vec<_>>();
    Ok(String::from_utf16(
        utf16
            .get(start..end)
            .context("out-of-bounds UTF-16 range")?,
    )?)
}

impl Book {
    fn marker(&self, n: &Note) -> Result<String> {
        text_at(
            &self.paragraphs[n.chapter][n.paragraph],
            n.start.context("no start")?,
            n.end.context("no end")?,
        )
    }

    // Reconstruct the exact source, including the label, independently of the preview.
    fn source(&self, n: &Note) -> Result<String> {
        let mut texts = Vec::new();
        for range in &n.ranges {
            let chapter = usize::try_from(range.chapter_index)?;
            assert_eq!(range.chapter_key, format!("c{chapter}.xhtml"));
            let start = usize::try_from(range.start_paragraph_index)?;
            let end = usize::try_from(range.end_paragraph_index)?;
            assert!(start <= end && end < self.paragraphs[chapter].len());
            for (i, s) in self.paragraphs[chapter]
                .iter()
                .enumerate()
                .take(end + 1)
                .skip(start)
            {
                let a = if i == start {
                    usize::try_from(range.start_utf16)?
                } else {
                    0
                };
                let b = if i == end {
                    usize::try_from(range.end_utf16)?
                } else {
                    units(s)
                };
                texts.push(text_at(s, a, b)?);
            }
        }
        Ok(texts.join("\n"))
    }
}

#[test]
fn e05_one_bounded_definition_leaves_both_novel_paragraphs_visible() -> Result<()> {
    let robe = "① 古代祭神、祭祖时穿的白衣。";
    let first = "因为睡眠不足的缘故，他一直没有抬头。";
    let second = "来宾们敬献玉串过后，依次回到座位。";
    fixture(
        &[&format!(
            "<p>他穿上白衣①。</p><p>{robe}</p><p>{first}</p><p>{second}</p>"
        )],
        |p, id, b| {
            assert_eq!(b.notes.len(), 1);
            let note = &b.notes[0];
            assert_eq!(b.marker(note)?, "①");
            assert_eq!(note.body, "古代祭神、祭祖时穿的白衣。");
            assert_eq!(note.ranges.len(), 1);
            let r = &note.ranges[0];
            assert_eq!(
                (
                    r.chapter_index,
                    r.start_paragraph_index,
                    r.end_paragraph_index
                ),
                (0, 1, 1)
            );
            assert_eq!(b.source(note)?, robe);
            assert_eq!(b.paragraphs[0][2..], [first, second]);
            let totals: (i64, i64) = p.db.query_row(
                "SELECT (SELECT count(*) FROM epub_definitions WHERE book_id=?1),
                    (SELECT count(*) FROM epub_definition_ranges WHERE book_id=?1)",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(totals, (1, 1));
            Ok(())
        },
    )
}

#[test]
fn e06_one_click_per_definition_even_in_a_shared_paragraph_or_container() -> Result<()> {
    for block in [
        "<p>③ 东门。 ④ 西门。 ⑤ 南门。</p>",
        "<aside epub:type='footnote'><p>③ 东门。</p><p>④ 西门。</p><p>⑤ 南门。</p></aside>",
    ] {
        let page =
            format!("<p>1. 封面</p><p>甲③乙④丙⑤。</p><h2>注释</h2>{block}<p>他们随后上了车。</p>");
        fixture(&[&page], |p, id, b| {
            assert_eq!(b.notes.len(), 3, "{block}");
            for (i, (marker, body)) in [("③", "东门。"), ("④", "西门。"), ("⑤", "南门。")]
                .into_iter()
                .enumerate()
            {
                let n = &b.notes[i];
                assert_eq!(b.marker(n)?, marker);
                assert_eq!(n.body, body, "{block}");
                assert_eq!(n.ranges.len(), 1);
                assert_eq!(b.source(n)?, format!("{marker} {body}"));
                assert!(
                    b.notes[..i]
                        .iter()
                        .all(|other| other.definition != n.definition)
                );
            }
            let ambiguous:i64=p.db.query_row(
                "SELECT count(*) FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
                 WHERE l.book_id=? AND l.channel='annotation' AND
                  (coalesce(l.candidates_json,'[]') NOT IN ('[]','null') OR coalesce(d.candidates_json,'[]') NOT IN ('[]','null'))",
                [id],|r| r.get(0))?;
            assert_eq!(ambiguous, 0);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn e06_explicit_target_wins_over_duplicate_markers_and_cover_list() -> Result<()> {
    fixture(
        &[
            "<p>1. 封面</p><p>城门<a epub:type='noteref' href='#right'>③</a></p>\
        <h2>注释</h2><p id='other'>③ 另一条。</p><p id='right'>③ 城西。</p><p>④ 郊外。</p>",
        ],
        |_, _, b| {
            assert_eq!(b.notes.len(), 1);
            let n = &b.notes[0];
            assert_eq!(n.body, "城西。");
            assert_eq!(b.source(n)?, "③ 城西。");
            Ok(())
        },
    )
}

#[test]
fn e07_marker_variants_stop_the_previous_entry_under_either_heading() -> Result<()> {
    for heading in ["注文", "註文"] {
        for marker in ["〔3〕", "（3）", "³", "㉑", "❸", "注3"] {
            let page = format!(
                "<p>甲②乙{marker}。</p><h2>{heading}</h2><p>② 前条。 {marker} 后条。</p><p>故事仍在继续。</p>"
            );
            fixture(&[&page], |_, _, b| {
                assert_eq!(b.notes.len(), 2, "{heading} {marker}");
                assert_eq!(b.source(&b.notes[0])?, "② 前条。");
                assert_eq!(b.notes[0].body, "前条。");
                assert_eq!(b.marker(&b.notes[1])?, marker);
                assert_eq!(b.notes[1].body, "后条。");
                assert_eq!(b.source(&b.notes[1])?, format!("{marker} 后条。"));
                Ok(())
            })
            .with_context(|| format!("{heading} {marker}"))?;
        }
    }
    Ok(())
}

#[test]
fn e07_years_cubes_and_ordinary_lists_are_not_annotations() -> Result<()> {
    fixture(
        &[
            "<p>（2024）年修订，体积为 x³ + y³。</p><p>公式（3）见上文。</p>\
        <ol><li>1. 封面</li><li>2. 关于本书</li><li>3. 声明</li></ol><p>（3）普通列表项</p>",
        ],
        |p, id, b| {
            assert!(b.notes.is_empty(), "{:?}", b.notes);
            let count: i64 = p.db.query_row(
                "SELECT count(*) FROM epub_definitions WHERE book_id=?",
                [id],
                |r| r.get(0),
            )?;
            assert_eq!(count, 0);
            Ok(())
        },
    )
}

#[test]
fn e08_only_structural_containers_extend_a_note_across_paragraphs() -> Result<()> {
    for (open, close) in [
        ("<aside id='fn1' epub:type='footnote'>", "</aside>"),
        (
            "<ol role='doc-endnotes'><li id='fn1' role='doc-endnote'>",
            "</li></ol>",
        ),
    ] {
        let page = format!(
            "<p>书名<a epub:type='noteref' href='#fn1'>[1]</a>。</p>\
            {open}<p>校勘说明。</p><p>异文见𠮷本。</p>{close}<p>回到小说。</p>"
        );
        fixture(&[&page], |_, _, b| {
            assert_eq!(b.notes.len(), 1);
            let n = &b.notes[0];
            assert_eq!(
                n.body.lines().filter(|s| !s.is_empty()).collect::<Vec<_>>(),
                ["校勘说明。", "异文见𠮷本。"]
            );
            assert_eq!(b.source(n)?, "校勘说明。\n异文见𠮷本。");
            assert!(
                n.ranges
                    .iter()
                    .all(|r| r.hide_eligible && r.evidence == "explicit_container")
            );
            Ok(())
        })?;
    }
    fixture(
        &["<p>书名[1]。</p><h2>注释</h2><p>[1] 校勘说明。</p><p>异文见𠮷本。</p><p>回到小说。</p>"],
        |_, _, b| {
            assert_eq!(b.notes.len(), 1);
            assert_eq!(b.notes[0].body, "校勘说明。");
            assert_eq!(b.source(&b.notes[0])?, "[1] 校勘说明。");
            Ok(())
        },
    )
}

#[test]
fn e09_repeated_markers_are_chapter_local_but_each_click_keeps_its_own_return_position()
-> Result<()> {
    for marker in ["[1]", "①"] {
        let page = |name: &str| {
            format!("<p>𠮷甲{marker}又见{marker}。</p><h2>注释</h2><p>{marker} {name}。</p>")
        };
        fixture(&[&page("甲地"), &page("乙地")], |_, _, b| {
            assert_eq!(b.notes.len(), 4, "{marker}");
            for (chapter, name) in ["甲地", "乙地"].into_iter().enumerate() {
                let pair = &b.notes[chapter * 2..chapter * 2 + 2];
                assert_ne!(pair[0].link, pair[1].link);
                assert_eq!(pair[0].definition, pair[1].definition);
                for (n, start) in pair.iter().zip([3, 5 + units(marker)]) {
                    assert_eq!((n.chapter, n.paragraph), (chapter, 0));
                    assert_eq!((n.start, n.end), (Some(start), Some(start + units(marker))));
                    assert_eq!(b.marker(n)?, marker);
                    assert_eq!(n.body, format!("{name}。"));
                    assert_eq!(b.source(n)?, format!("{marker} {name}。"));
                    assert_eq!(n.ranges[0].chapter_index, chapter as i64);
                }
            }
            assert_ne!(b.notes[0].definition, b.notes[2].definition);
            Ok(())
        })?;
    }
    Ok(())
}

#[test]
fn e10_adjacent_icons_with_the_same_bitmap_resolve_by_occurrence() -> Result<()> {
    fixture(
        &[
            "<p>𠮷前<a epub:type='noteref' href='#fn1'><img src='mark.png' alt='①'/></a>\
        <a epub:type='noteref' href='#fn2'><img src='mark.png' alt='②'/></a>𠮷后</p>\
        <aside id='fn1' epub:type='footnote'><p>甲地。</p></aside>\
        <aside id='fn2' epub:type='footnote'><p>乙地。</p></aside>",
        ],
        |p, id, b| {
            assert_eq!(b.notes.len(), 2);
            assert_ne!(b.notes[0].definition, b.notes[1].definition);
            for (occ, n) in b.notes.iter().enumerate() {
                assert_eq!(n.image, Some(occ));
                assert_eq!(n.body, ["甲地。", "乙地。"][occ]);
                let (paragraph,offset):(usize,usize)=p.db.query_row(
                "SELECT x.paragraph_index,x.offset_utf16 FROM spine_image_slots x
                 JOIN spine_items s ON s.id=x.spine_id WHERE s.book_id=? AND s.ordinal=0 AND x.occurrence=?",
                rusqlite::params![id,occ],|r|Ok((r.get(0)?,r.get(1)?)))?;
                assert_eq!((paragraph, offset), (0, 3));
                assert_eq!(n.paragraph, paragraph);
                let line = &b.paragraphs[0][paragraph];
                assert_eq!(text_at(line, 0, offset)?, "𠮷前");
                for boundary in [n.start, n.end].into_iter().flatten() {
                    text_at(line, 0, boundary)?;
                }
            }
            Ok(())
        },
    )
}

#[test]
fn e14_split_heimu_redacts_note_previews_and_disables_hiding() -> Result<()> {
    fixture(
        &["<p>见<a epub:type='noteref' href='#fn1'>[1]</a>。</p>\
        <aside epub:type='footnote' id='fn1'><p>开头。</p><p>[黑<em>幕]</em>隐去的结局。</p></aside>"],
        |p, id, b| {
            assert_eq!(b.notes.len(), 1);
            let n = &b.notes[0];
            assert_eq!(n.body, "[黑幕]");
            assert!(!n.ranges.iter().any(|r| r.hide_eligible));
            assert!(
                b.paragraphs[0]
                    .iter()
                    .any(|s| s.contains("[黑幕]隐去的结局"))
            );
            let masked: bool = p.db.query_row(
                "SELECT d.has_heimu=1 AND instr(
                coalesce(d.body_runs_json,'') || coalesce(d.candidates_json,'') ||
                coalesce(l.candidates_json,'') || coalesce(d.image_caption,'') ||
                coalesce(d.image_alt,'') || coalesce(l.presentation,''),'隐去的结局')=0
             FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
             WHERE l.book_id=? AND l.link_id=?",
                rusqlite::params![id, n.link],
                |r| r.get(0),
            )?;
            assert!(masked);
            Ok(())
        },
    )
}
