//! E11–E13. Start every path with a closed v5 database and unchanged EPUB bytes.
use anyhow::{Context, Result};
use ps_db::{Partition, TextLocator, content::read_chapter_content, read_reader_catalog};
use ps_importer::{
    EpubUpgrade, Mode, import, repair_epub_images, repair_publisher_styles,
    upgrade_epub_prioritized,
};
use rusqlite::{Connection, params, types::Value};
use serde_json::json;
use std::{
    fs::File,
    io::{Cursor, Write},
    path::{Path, PathBuf},
};
use zip::{ZipWriter, write::SimpleFileOptions};

const INTRO: &str = "我们撰写本书，只献给你们——教义与学识的宠儿。请继续读下去。";
const ROBE: &str = "① 古代祭神、祭祖时穿的白衣。";
const PROSE: &str = "因为睡眠不足的缘故，他一直没有抬头。";

fn write_book(path: &Path) -> Result<()> {
    let mut zip = ZipWriter::new(File::create(path)?);
    let opt = SimpleFileOptions::default();
    zip.start_file("META-INF/container.xml", opt)?;
    write!(
        zip,
        "<container><rootfile full-path='book.opf'/></container>"
    )?;
    zip.start_file("book.opf", opt)?;
    write!(
        zip,
        "<package><manifest>
        <item id='a' href='intro.xhtml' media-type='application/xhtml+xml'/>
        <item id='b' href='chapter.xhtml' media-type='application/xhtml+xml'/>
        <item id='n' href='nav.xhtml' properties='nav' media-type='application/xhtml+xml'/>
        <item id='i' href='art.png' media-type='image/png'/>
        </manifest><spine><itemref idref='a'/><itemref idref='b'/></spine></package>"
    )?;
    zip.start_file("nav.xhtml", opt)?;
    write!(
        zip,
        "<html xmlns:epub='http://www.idpf.org/2007/ops'><body><nav epub:type='toc'><ol>
        <li><a href='chapter.xhtml'>第一章 凯特尔</a><ol>
        <li><a href='chapter.xhtml#part'>二</a></li></ol></li></ol></nav></body></html>"
    )?;
    zip.start_file("intro.xhtml", opt)?;
    write!(zip, "<html><body><p>{INTRO}</p></body></html>")?;
    zip.start_file("chapter.xhtml", opt)?;
    write!(
        zip,
        "<html><body><h1>第一章 凯特尔</h1><p>𠮷在渡口穿上白衣①。</p>\
        <p>{ROBE}</p><p>{PROSE}</p><p>来宾们敬献玉串过后，依次离席。</p>\
        <h2 id='part'>二</h2><p>后来。</p><img src='art.png' alt='插图'/></body></html>"
    )?;
    let mut png = Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(160, 120, image::Rgba([100, 80, 60, 255]))
        .write_to(&mut png, image::ImageFormat::Png)?;
    zip.start_file("art.png", opt)?;
    zip.write_all(&png.into_inner())?;
    zip.finish()?;
    Ok(())
}

// Every fixture owns one fresh partition. Compare SQLite values, including nulls,
// locator JSON, timestamps and IDs, without serializing them through a reader DTO.
type Snapshot = Vec<Vec<Vec<Value>>>;

fn snapshot(db: &Connection, queries: &[&str]) -> Result<Snapshot> {
    queries
        .iter()
        .map(|sql| {
            let mut stmt = db.prepare(sql)?;
            let width = stmt.column_count();
            let rows = stmt.query_map([], |r| {
                (0..width)
                    .map(|i| r.get::<_, Value>(i))
                    .collect::<rusqlite::Result<Vec<_>>>()
            })?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
        })
        .collect()
}

fn personal(db: &Connection) -> Result<Snapshot> {
    snapshot(
        db,
        &[
            "SELECT * FROM reading_progress ORDER BY book_id",
            "SELECT * FROM bookmarks ORDER BY id",
            "SELECT * FROM marks ORDER BY id",
        ],
    )
}

fn projection(db: &Connection) -> Result<Snapshot> {
    snapshot(
        db,
        &[
            "SELECT availability,semantic_version,semantic_generation FROM local_books ORDER BY id",
            "SELECT id,ordinal,title,title_meta_json,content_digest FROM spine_items ORDER BY ordinal",
            "SELECT * FROM reader_catalog_state ORDER BY book_id",
            "SELECT * FROM reader_toc_nodes ORDER BY generation,ordinal",
            "SELECT * FROM epub_links ORDER BY generation,link_id",
            "SELECT * FROM epub_definitions ORDER BY generation,definition_id",
            "SELECT * FROM epub_definition_ranges ORDER BY generation,definition_id,ordinal",
        ],
    )
}

fn digests(db: &Connection) -> Result<Vec<String>> {
    Ok(db
        .prepare("SELECT content_digest FROM spine_items ORDER BY ordinal")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}

struct Legacy {
    p: Partition,
    id: String,
    path: PathBuf,
    dir: tempfile::TempDir,
    personal: Snapshot,
    digests: Vec<String>,
    previous: i64,
}

impl Legacy {
    fn open() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("old.epub");
        write_book(&path)?;
        let mut p = Partition::open(dir.path(), "device")?;
        let id = import(&mut p, &path, Mode::Link)?;
        let previous: i64 = p.db.query_row(
            "SELECT semantic_generation FROM local_books WHERE id=?",
            [&id],
            |r| r.get(0),
        )?;
        let digests = digests(&p.db)?;
        assert_eq!(digests.len(), 2);
        assert!(digests.iter().all(|d| !d.is_empty()));
        p.save_locator(
            &id,
            &TextLocator {
                chapter_index: 1,
                chapter_key: "chapter.xhtml".into(),
                paragraph_index: 1,
                offset_utf16: 3,
            },
            Some(0.42),
        )?;
        p.db.execute("INSERT INTO bookmarks(id,book_id,chapter_index,chapter_key,chapter_title,excerpt,created_at)
            VALUES('rb:1:3:keep',?,1,'chapter.xhtml','第一章 凯特尔','渡口',19)",[&id])?;
        let locator = json!({"chapterIndex":1,"chapterKey":"chapter.xhtml","paragraphIndex":1,
            "startUtf16":3,"endUtf16":5})
        .to_string();
        for (key, kind, note) in [("h", "highlight", ""), ("n", "note", "保留笔记")] {
            p.db.execute(
                "INSERT INTO marks(id,book_id,kind,locator_json,quote,note,updated_at)
                VALUES(?,?,?,?,'渡口',?,42)",
                params![key, id, kind, locator, note],
            )?;
        }
        let personal = personal(&p.db)?;
        assert_eq!(personal.iter().map(Vec::len).collect::<Vec<_>>(), [1, 1, 2]);
        // Only metadata regresses. In particular, no content version, HTML or
        // content_digest is changed to force an otherwise unnecessary reflow.
        p.db.execute(
            "UPDATE spine_items SET title=? WHERE ordinal=0",
            [INTRO.chars().take(24).collect::<String>()],
        )?;
        p.db.execute(
            "UPDATE spine_items SET title='旧目录标题' WHERE ordinal=1",
            [],
        )?;
        p.db.execute(
            "UPDATE spine_items SET title_meta_json=json_object(
                 'navigationTitle',title,'source','opening','display','none')",
            [],
        )?;
        assert_eq!(
            p.db.execute(
                "UPDATE epub_definitions SET body_text=? WHERE book_id=?",
                params![format!("{ROBE}\n{PROSE}"), id]
            )?,
            1
        );
        p.db.execute_batch(
            "BEGIN;
            UPDATE local_books SET semantic_version=3;
            DROP TABLE epub_definition_ranges;
            DROP TABLE reader_toc_nodes;
            DROP TABLE reader_catalog_state;
            PRAGMA user_version=5;
            COMMIT;",
        )?;
        drop(p);
        let p = Partition::open(dir.path(), "device")?;
        assert_eq!(
            p.db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?,
            6
        );
        assert!(read_reader_catalog(&p.db, &id)?.is_none());
        let old = Self {
            p,
            id,
            path,
            dir,
            personal,
            digests,
            previous,
        };
        old.assert_readable()?;
        assert!(EpubUpgrade::needed(&old.p.db, &old.id)?);
        Ok(old)
    }

    fn assert_readable(&self) -> Result<()> {
        let db = &self.p.db;
        assert_eq!(personal(db)?, self.personal);
        assert_eq!(digests(db)?, self.digests);
        let ready: bool = db.query_row(
            "SELECT availability='ready' FROM local_books WHERE id=?",
            [&self.id],
            |r| r.get(0),
        )?;
        assert!(ready);
        let content = read_chapter_content(db, &format!("{}-1", self.id))?;
        assert_eq!(
            content.paragraphs[1..4],
            ["𠮷在渡口穿上白衣①。", ROBE, PROSE]
        );
        Ok(())
    }

    fn upgrade(&self) -> Result<EpubUpgrade> {
        EpubUpgrade::run(
            &self.p,
            &self.id,
            Some(&mut File::open(&self.path)?),
            Some(1),
            |_| {},
        )
    }

    fn assert_current(&self) -> Result<()> {
        self.assert_readable()?;
        let db = &self.p.db;
        let (version, generation): (i64, i64) = db.query_row(
            "SELECT semantic_version,semantic_generation FROM local_books WHERE id=?",
            [&self.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!((version, generation), (4, self.previous + 1));
        let catalog = read_reader_catalog(db, &self.id)?.context("missing reader catalog")?;
        assert_eq!(catalog.version, 1);
        let root = catalog
            .nodes
            .iter()
            .find(|n| n.title == "第一章 凯特尔")
            .context("missing chapter")?;
        let child = catalog
            .nodes
            .iter()
            .find(|n| n.title == "二")
            .context("missing subsection")?;
        assert_eq!(child.parent_id.as_ref(), Some(&root.id));
        assert!(root.count_as_chapter && !child.count_as_chapter);
        let target = child.target.as_ref().context("missing section target")?;
        assert_eq!((target.chapter_index, target.paragraph_index), (1, Some(5)));
        assert!(
            catalog
                .nodes
                .iter()
                .all(|n| !n.title.contains("我们撰写") && n.title != "旧目录标题")
        );
        let titles = db
            .prepare("SELECT title FROM spine_items ORDER BY ordinal")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert!(!titles[0].trim().is_empty() && !titles[0].contains("我们撰写"));
        assert_eq!(titles[1], "第一章 凯特尔");
        let clean: usize = db.query_row(
            "SELECT count(*) FROM spine_items WHERE book_id=?
             AND json_extract(title_meta_json,'$.navigationTitle')=title
             AND json_extract(title_meta_json,'$.source') NOT IN ('','opening','legacy')",
            [&self.id],
            |r| r.get(0),
        )?;
        assert_eq!(clean, 2);
        // Catalog and semantics have independent generation counters. Every
        // table must agree with its own active state, even after a repair.
        let stale: i64 = db.query_row(
            "SELECT (SELECT count(*) FROM reader_toc_nodes WHERE generation<>?1)
                  + (SELECT count(*) FROM epub_links WHERE generation<>?2)
                  + (SELECT count(*) FROM epub_definitions WHERE generation<>?2)
                  + (SELECT count(*) FROM epub_definition_ranges r
                     LEFT JOIN epub_definitions d USING(book_id,generation,definition_id)
                     WHERE r.generation<>?2 OR d.definition_id IS NULL)",
            params![catalog.generation, generation],
            |r| r.get(0),
        )?;
        assert_eq!(stale, 0);
        let ranges: i64 = db.query_row("SELECT count(*) FROM epub_definition_ranges", [], |r| {
            r.get(0)
        })?;
        assert_eq!(ranges, 1);
        let exact:i64=db.query_row(
            "SELECT count(*) FROM epub_links l JOIN epub_definitions d USING(book_id,generation,definition_id)
                JOIN epub_definition_ranges r USING(book_id,generation,definition_id)
             WHERE l.book_id=?1 AND l.channel='annotation' AND l.chapter_index=1 AND l.paragraph_index=1
               AND d.body_text='古代祭神、祭祖时穿的白衣。' AND r.chapter_key='chapter.xhtml'
               AND r.chapter_index=1 AND r.start_paragraph=2 AND r.start_utf16=0
               AND r.end_paragraph=2 AND r.end_utf16=?2",
            params![self.id,ROBE.encode_utf16().count()],|r|r.get(0))?;
        assert_eq!(exact, 1);
        assert!(!EpubUpgrade::needed(db, &self.id)?);
        Ok(())
    }
}

#[test]
fn e11_v5_upgrade_rebuilds_catalog_notes_and_titles_despite_identical_digests() -> Result<()> {
    let b = Legacy::open()?;
    // Explicit V0 and absent state are both found in old books.
    b.p.db.execute("INSERT INTO reader_catalog_state(book_id,catalog_version,catalog_generation,node_count,chapter_count)
        VALUES(?,0,0,0,0)",[&b.id])?;
    let mut order = Vec::new();
    upgrade_epub_prioritized(&b.p, &b.id, &mut File::open(&b.path)?, Some(1), |index| {
        assert!(b.p.db.is_autocommit());
        order.push(index);
    })?;
    assert_eq!(order, [1, 0]);
    b.assert_current()
}

#[test]
fn e12_missing_original_keeps_v3_readable_then_one_retry_is_enough() -> Result<()> {
    let b = Legacy::open()?;
    let before = projection(&b.p.db)?;
    let moved = b.dir.path().join("moved.epub");
    std::fs::rename(&b.path, &moved)?;
    for _ in 0..2 {
        assert_eq!(
            EpubUpgrade::run(&b.p, &b.id, None, None, |_| panic!(
                "missing source committed"
            ))?,
            EpubUpgrade::SourceRequired
        );
        b.assert_readable()?;
        assert_eq!(projection(&b.p.db)?, before);
    }
    let jobs: i64 = b.p.db.query_row(
        "SELECT count(*) FROM jobs WHERE kind='migrate' AND root_ref=? AND phase='source_required'",
        [&b.id],
        |r| r.get(0),
    )?;
    assert_eq!(jobs, 1);
    std::fs::rename(&moved, &b.path)?;
    assert_eq!(b.upgrade()?, EpubUpgrade::Upgraded);
    b.assert_current()?;
    let current = projection(&b.p.db)?;
    assert_eq!(b.upgrade()?, EpubUpgrade::Current);
    assert_eq!(projection(&b.p.db)?, current);
    b.assert_current()
}

#[test]
fn e12_range_write_failure_rolls_back_then_reopen_retries_without_partial_rows() -> Result<()> {
    let mut b = Legacy::open()?;
    let before = projection(&b.p.db)?;
    b.p.db.execute_batch(
        "CREATE TEMP TRIGGER interrupt_range AFTER INSERT ON epub_definition_ranges
         BEGIN SELECT RAISE(ABORT,'interrupted range write'); END;",
    )?;
    let mut callbacks = Vec::new();
    let err = EpubUpgrade::run(&b.p, &b.id, Some(&mut File::open(&b.path)?), None, |i| {
        callbacks.push(i)
    })
    .unwrap_err();
    assert!(
        format!("{err:#}").contains("interrupted range write"),
        "{err:#}"
    );
    assert!(callbacks.is_empty() && b.p.db.is_autocommit());
    assert_eq!(projection(&b.p.db)?, before);
    b.assert_readable()?;
    drop(b.p);
    b.p = Partition::open(b.dir.path(), "device")?;
    assert_eq!(projection(&b.p.db)?, before);
    assert_eq!(b.upgrade()?, EpubUpgrade::Upgraded);
    b.assert_current()?;
    assert_eq!(b.upgrade()?, EpubUpgrade::Current);
    b.assert_current()
}

#[test]
fn e13_image_repair_refreshes_the_same_book_generation() -> Result<()> {
    let b = Legacy::open()?;
    assert_eq!(b.p.db.execute("DELETE FROM spine_image_slots", [])?, 1);
    repair_epub_images(&b.p, &b.id, &mut File::open(&b.path)?)?;
    let images: i64 =
        b.p.db
            .query_row("SELECT count(*) FROM spine_image_slots", [], |r| r.get(0))?;
    assert_eq!(images, 1);
    b.assert_current()
}

#[test]
fn e13_style_repair_refreshes_the_same_book_generation() -> Result<()> {
    let b = Legacy::open()?;
    b.p.db.execute("DELETE FROM publisher_chapters", [])?;
    repair_publisher_styles(&b.p, &b.id, &mut File::open(&b.path)?)?;
    let layouts: i64 =
        b.p.db
            .query_row("SELECT count(*) FROM publisher_chapters", [], |r| r.get(0))?;
    assert_eq!(layouts, 2);
    b.assert_current()
}

#[test]
fn e13_manual_reparse_commits_once_and_leaves_no_orphan_ranges() -> Result<()> {
    let b = Legacy::open()?;
    let mut seen = Vec::new();
    assert_eq!(
        EpubUpgrade::reparse(&b.p, &b.id, &mut File::open(&b.path)?, |i| seen.push(i))?,
        EpubUpgrade::Upgraded
    );
    assert_eq!(seen, [0, 1]);
    b.assert_current()?;
    assert_eq!(b.upgrade()?, EpubUpgrade::Current);
    b.assert_current()
}
