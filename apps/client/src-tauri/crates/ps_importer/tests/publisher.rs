use anyhow::Result;
use ps_db::Partition;
use ps_importer::{
    EPUB_CONTENT_VERSION, EpubUpgrade, Mode, import, publisher_font, repair_publisher_styles,
    upgrade_epub,
};
use serde_json::Value;
use std::{fs::File, io::Write, path::Path};
use zip::{ZipWriter, write::SimpleFileOptions};

fn fixture(path: &Path) -> Result<()> {
    let mut zip = ZipWriter::new(File::create(path)?);
    let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (name, data) in [
        ("mimetype", "application/epub+zip"),
        (
            "META-INF/container.xml",
            r#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        ),
        (
            "OPS/book.opf",
            r#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Letters</dc:title><dc:identifier id="uid">letters</dc:identifier><dc:language>zh</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata>
        <manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="css" href="css/style.css" media-type="text/css"/><item id="f" href="one.ttf" media-type="font/ttf"/><item id="g" href="two.ttf" media-type="font/ttf"/><item id="bad" href="bad.ttf" media-type="font/ttf"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/></manifest>
        <spine><itemref idref="a"/><itemref idref="b" properties="rendition:layout-pre-paginated"/></spine></package>"#,
        ),
        (
            "OPS/nav.xhtml",
            r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目录</title></head><body><nav epub:type="toc"><ol><li><a href="a.xhtml">信</a></li><li><a href="b.xhtml">图</a></li></ol></nav></body></html>"#,
        ),
        (
            "OPS/css/style.css",
            r#"@import "https://example.org/x";
        @font-face{font-family:'One';src:local('Private'),url('../missing.ttf'),url('../one.ttf') format('truetype')}
        @font-face{font-family:Two;src:url(../two.ttf)}
        @font-face{font-family:Bad;src:url(../bad.ttf)}
        @font-face{font-family:Remote;src:url(https://example.org/f.ttf)}
        @font-face{font-family:Outside;src:url(../../../OPS/one.ttf)}
        body{font-family:One,serif} .letter > p{font-family:Two,cursive;font-size:120%;text-indent:1em;margin:1em 0 2em}
        .letter span{font-family:One,serif;letter-spacing:0.1em} p{position:fixed; background:url(https://example.org/image);font-weight:700!important}
        "#,
        ),
        (
            "OPS/a.xhtml",
            r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>信</title><link rel="stylesheet" href="css/style.css"/><style>.verse{writing-mode:vertical-rl;text-align:center}</style></head><body>
        <p>正文</p><div class="letter"><p onclick="bad()">信𠮷<span style="font-style:italic;text-emphasis:dot">甲</span>乙</p><p>第二封</p></div>
        <p class="verse">春
秋<br/>冬</p><p class="monologue" style="font-family:Bad, monospace"><ruby>字<rt>zi</rt></ruby></p><script>bad()</script>
        <p style="font-family:Remote,sans-serif">远</p><p style="font-family:Outside">外</p></body></html>"#,
        ),
        (
            "OPS/b.xhtml",
            r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>图</title><meta name="viewport" content="width=900,height=1200"/></head><body><p style="position:absolute;left:30px;top:40px;width:800px">页</p></body></html>"#,
        ),
        ("OPS/bad.ttf", "not a font"),
    ] {
        zip.start_file(name, opt)?;
        zip.write_all(data.as_bytes())?
    }
    for (name, ttf) in [("one", "Newsreader"), ("two", "JetBrainsMono")] {
        zip.start_file(format!("OPS/{name}.ttf"), opt)?;
        zip.write_all(&std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join(
            format!("../../../../web/assets/fonts-source/{ttf}-Variable.ttf"),
        ))?)?;
    }
    zip.finish()?;
    Ok(())
}
#[test]
fn styles_and_verified_repair_preserve_every_anchor() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("a.epub");
    fixture(&path)?;
    let mut p = Partition::open(&dir.path().join("db"), "device")?;
    let book = import(&mut p, &path, Mode::Link)?;
    let read = |sql: &str| -> Result<String> { Ok(p.db.query_row(sql, [], |r| r.get(0))?) };
    let manifest = read("SELECT manifest FROM publisher_books")?;
    let m: Value = serde_json::from_str(&manifest)?;
    assert_eq!(m["_inline"], EPUB_CONTENT_VERSION);
    let first = read(
        "SELECT presentation FROM publisher_chapters JOIN spine_items ON spine_id=id WHERE ordinal=0",
    )?;
    let a: Value = serde_json::from_str(&first)?;
    let rows = &a["paragraphs"];
    let style = |i: &str| &m["styles"][rows[i]["styleId"].as_str().unwrap()];
    assert_eq!(m["fontRefs"], serde_json::json!(["f0", "f1"]));
    assert_eq!(style("0")["fontRef"], "f0");
    assert_eq!(style("1")["semanticRole"], "letter");
    assert_eq!(style("1")["fontRef"], "f1");
    assert_eq!(style("1")["blockSpacing"]["after"], 2.);
    assert_eq!(rows["1"]["styleId"], rows["2"]["styleId"]);
    let run = &rows["1"]["runs"][0];
    assert_eq!(run["start"], 3);
    assert_eq!(run["end"], 4);
    let inline = &m["styles"][run["styleId"].as_str().unwrap()];
    assert_eq!(inline["fontRef"], "f0");
    assert_eq!(inline["emphasis"], "dot");
    assert_eq!(inline["fontStyle"], "italic");
    assert_eq!(style("3")["writingMode"], "vertical-rl");
    assert_eq!(rows["3"]["breaks"], serde_json::json!([1]));
    assert_eq!(style("4")["fallbackFamily"], "monospace");
    for i in ["4", "5", "6"] {
        assert!(style(i)["fontRef"].is_null())
    }
    for s in [
        "fontWeight",
        "fixed",
        "http",
        "../",
        "bad()",
        "onclick",
        "important",
    ] {
        assert!(!manifest.contains(s))
    }
    let html =
        read("SELECT coalesce(html,ps_inflate(html_blob)) FROM spine_items WHERE ordinal=0")?;
    assert!(html.contains("<ruby>") && !html.contains("bad()") && !html.contains("style="));
    let b: Value = serde_json::from_str(&read(
        "SELECT presentation FROM publisher_chapters JOIN spine_items ON spine_id=id WHERE ordinal=1",
    )?)?;
    assert_eq!(b["canvas"]["width"], 900);
    assert_eq!(b["paragraphs"]["0"]["box"]["x"], 30);
    p.db.execute_batch(
        "DELETE FROM publisher_books;DELETE FROM publisher_chapters;DELETE FROM publisher_fonts;",
    )?;
    p.db.execute(
        "INSERT INTO reading_progress(book_id,current_locator,updated_at) VALUES(?,'point',1)",
        [&book],
    )?;
    p.db.execute("INSERT INTO reading_sessions(id,book_id,started_at,ended_at,active_spans_json,credited_seconds,sync_state) VALUES('s',?,0,3000,'[]',3,'local')",[&book])?;
    p.db.execute(
        "INSERT INTO bookmarks VALUES('b',?,0,'OPS/a.xhtml','Letters','excerpt',2)",
        [&book],
    )?;
    for k in ["bookmark", "highlight", "note"] {
        p.db.execute("INSERT INTO marks(id,book_id,kind,locator_json,note,updated_at) VALUES(?1,?2,?1,'point','memo',1)",[k,&book])?;
    }
    let snapshot = || {
        read(
            "SELECT json_array((SELECT group_concat(id||spine_id||paragraph) FROM fts_map),(SELECT group_concat(id||coalesce(paragraphs_json,ps_inflate(paragraphs_blob))||coalesce(html,ps_inflate(html_blob))) FROM spine_items),(SELECT group_concat(id||book_id||locator_json||note) FROM marks),(SELECT chapter_key||excerpt FROM bookmarks),(SELECT current_locator FROM reading_progress),(SELECT credited_seconds FROM reading_sessions))",
        )
    };
    let before = snapshot()?;
    assert!(
        repair_publisher_styles(
            &p,
            &book,
            &mut File::open(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml"))?
        )
        .is_err()
    );
    let mut file = File::open(path)?;
    p.db.execute(
        "UPDATE spine_items SET stable_chapter_key='changed' WHERE ordinal=1",
        [],
    )?;
    assert!(repair_publisher_styles(&p, &book, &mut file).is_err());
    assert_eq!(
        read("SELECT CAST(count(*) AS TEXT) FROM publisher_chapters")?,
        "0"
    );
    p.db.execute(
        "UPDATE spine_items SET stable_chapter_key=href WHERE ordinal=1",
        [],
    )?;
    repair_publisher_styles(&p, &book, &mut file)?;
    assert_eq!(snapshot()?, before);
    let repaired: Value = serde_json::from_str(&read("SELECT manifest FROM publisher_books")?)?;
    assert_eq!(repaired["_links"], 0);
    assert_eq!(repaired, m);
    assert!(!EpubUpgrade::needed(&p.db, &book)?);

    // Simulate a legacy v4 manifest without a recorded link count.
    p.db.execute(
        "UPDATE publisher_books SET manifest=json_remove(json_set(manifest,'$._inline',4),'$._links')
         WHERE book_id=?",
        [&book],
    )?;
    assert!(EpubUpgrade::needed(&p.db, &book)?);
    upgrade_epub(&p, &book, &mut file)?;
    assert_eq!(snapshot()?, before);
    let upgraded: Value = serde_json::from_str(&read("SELECT manifest FROM publisher_books")?)?;
    assert_eq!(upgraded, m);
    assert!(!EpubUpgrade::needed(&p.db, &book)?);
    Ok(())
}
#[test]
fn damaged_and_oversized_fonts_fail_closed() {
    assert!(publisher_font(b"wOF2".to_vec(), "invalid").is_err());
    assert!(publisher_font(vec![0; (24 << 20) + 1], "").is_err());
}

#[test]
fn container_positions_and_spacing_are_not_paragraph_properties() -> Result<()> {
    for (fixed, nested) in [(true, false), (false, false), (true, true)] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("flow.epub");
        let mut zip = ZipWriter::new(File::create(&path)?);
        let layout = if fixed {
            "rendition:layout-pre-paginated"
        } else {
            ""
        };
        let child = if nested {
            "position:absolute;left:0;top:0"
        } else {
            ""
        };
        for (name, body) in [
            ("mimetype", "application/epub+zip".to_owned()),
            (
                "book.opf",
                format!(
                    r#"<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a" properties="{layout}"/></spine></package>"#
                ),
            ),
            (
                "a.xhtml",
                format!(
                    r#"<html><head><meta name="viewport" content="width=900,height=1200"/></head><body><div style="position:absolute;left:80px;top:150px;width:600px;margin:2em;font-style:italic"><p style="{child}">第一段</p><p>第二段</p></div></body></html>"#
                ),
            ),
        ] {
            zip.start_file(name, SimpleFileOptions::default())?;
            zip.write_all(body.as_bytes())?;
        }
        zip.finish()?;
        let mut p = Partition::open(&dir.path().join("db"), "device")?;
        import(&mut p, &path, Mode::Link)?;
        let read = |sql: &str| -> Result<Value> {
            Ok(serde_json::from_str(
                &p.db.query_row(sql, [], |r| r.get::<_, String>(0))?,
            )?)
        };
        let layout = read("SELECT presentation FROM publisher_chapters")?;
        let manifest = read("SELECT manifest FROM publisher_books")?;
        for index in ["0", "1"] {
            let row = &layout["paragraphs"][index];
            assert!(row["box"].is_null());
            let style = &manifest["styles"][row["styleId"].as_str().unwrap()];
            assert!(style["blockSpacing"].is_null());
            assert_eq!(style["fontStyle"], "italic");
        }
        if fixed && !nested {
            assert_eq!(
                layout["fixedFlow"]["containers"],
                serde_json::json!([{"start":0,"endExclusive":2,"box":{"x":80,"y":150,"width":600,"height":null}}])
            );
        } else {
            assert!(layout["fixedFlow"].is_null() && layout["canvas"].is_null());
        }
    }
    Ok(())
}
