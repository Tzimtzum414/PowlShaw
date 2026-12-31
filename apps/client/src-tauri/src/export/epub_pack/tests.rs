use super::*;
use flate2::{Compression, write::DeflateEncoder};
fn setup(root: &Path) -> Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE local_books(id,source_kind,title,author,language,status,enrolled,availability);
        INSERT INTO local_books VALUES('b','reading_book','<book>','A & B','zh','concluded',1,'ready');
        CREATE TABLE denied_local_books(id);
        CREATE TABLE spine_items(id,book_id,title,kind,ordinal,html,paragraphs_json);
        INSERT INTO spine_items VALUES('s','b','chapter & 1','chapter',0,'','[\"read & learn\"]');
        CREATE TABLE cover_variants(book_id,relative_path,width);
        CREATE TABLE assets(book_id,relative_path,kind,state,canonical_chapter_slug,origin);
        CREATE TABLE spine_images(spine_id,ordinal,href);
        INSERT INTO spine_images VALUES('s',0,'img.webp');
        INSERT INTO cover_variants VALUES('b','img.webp',480);")?;
    db.execute_batch(
        "ALTER TABLE local_books ADD COLUMN local_file_released INTEGER DEFAULT 0;
        ALTER TABLE spine_items ADD COLUMN href TEXT;
        ALTER TABLE spine_items ADD COLUMN asset_id TEXT;
        ALTER TABLE assets ADD COLUMN id TEXT;
        ALTER TABLE spine_items ADD COLUMN paragraphs_blob BLOB;
        ALTER TABLE spine_items ADD COLUMN html_blob BLOB;
        ALTER TABLE spine_items ADD COLUMN content_codec TEXT;",
    )?;
    ps_db::content::register(&db)?;
    std::fs::write(
        root.join("img.webp"),
        b"RIFF\x12\0\0\0WEBPVP8L\x06\0\0\0\x2f\0\0\0\0\0",
    )?;
    Ok(db)
}
fn deflate(text: &str) -> Result<Vec<u8>> {
    let mut z = DeflateEncoder::new(Vec::new(), Compression::fast());
    z.write_all(text.as_bytes())?;
    Ok(z.finish()?)
}
#[test]
fn archive_and_deflate() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let db = setup(root)?;
    let file = pack(&db, root, "b", Format::Epub)?;
    let mut zip = zip::ZipArchive::new(File::open(file)?)?;
    {
        let mut first = zip.by_index(0)?;
        assert_eq!(first.name(), "mimetype");
        assert_eq!(first.compression(), CompressionMethod::Stored);
        let mut mime = String::new();
        first.read_to_string(&mut mime)?;
        assert_eq!(mime, "application/epub+zip");
    }
    for path in [
        "META-INF/container.xml",
        "OEBPS/content.opf",
        "OEBPS/nav.xhtml",
        "OEBPS/chapter0.xhtml",
    ] {
        let mut text = String::new();
        zip.by_name(path)?.read_to_string(&mut text)?;
        assert!(text.starts_with("<?xml"));
        if path.ends_with("chapter0.xhtml") {
            assert!(text.contains("read &amp; learn") && text.contains("images/img0_0.webp"));
        }
        if path.ends_with("opf") {
            assert!(text.contains("cover-image"));
        }
    }
    assert!(zip.by_name("OEBPS/images/img0_0.webp")?.size() > 0);
    db.execute("UPDATE spine_items SET content_codec='deflate_v1',paragraphs_blob=?,html_blob=?,paragraphs_json=NULL,html=NULL",params![deflate("[\"compressed\"]")?,deflate("")?])?;
    assert!(std::fs::read_to_string(pack(&db, root, "b", Format::Txt)?)?.contains("compressed"));
    db.execute(
        "UPDATE spine_items SET html_blob=?",
        [deflate("<p>HTML only</p>")?],
    )?;
    assert!(std::fs::read_to_string(pack(&db, root, "b", Format::Txt)?)?.contains("HTML only"));
    Ok(())
}
#[test]
fn missing_media_and_discontinuous_spine_never_leave_a_share_file() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let db = setup(root)?;
    db.execute("UPDATE spine_items SET ordinal=1", [])?;
    assert_eq!(
        pack(&db, root, "b", Format::Txt).unwrap_err().to_string(),
        "book_not_offline"
    );
    db.execute("UPDATE spine_items SET ordinal=0", [])?;
    db.execute("UPDATE spine_images SET href='missing.png'", [])?;
    assert_eq!(
        pack(&db, root, "b", Format::Epub).unwrap_err().to_string(),
        "book_not_offline"
    );
    db.execute("UPDATE spine_images SET href='../private.png'", [])?;
    assert_eq!(
        pack(&db, root, "b", Format::Epub).unwrap_err().to_string(),
        "unsafe_asset"
    );
    assert!(
        std::fs::read_dir(root.join("share-cache"))?
            .next()
            .is_none()
    );
    Ok(())
}

#[test]
fn fails_closed_before_file_creation() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let db = setup(root)?;
    for (sql, code) in [
        (
            "UPDATE local_books SET status='taken_down'",
            "book_taken_down",
        ),
        (
            "UPDATE local_books SET status='active'; INSERT INTO denied_local_books VALUES('b')",
            "book_taken_down",
        ),
        (
            "DELETE FROM denied_local_books; UPDATE local_books SET enrolled=0",
            "book_not_offline",
        ),
        (
            "UPDATE local_books SET enrolled=1,availability='downloading'",
            "book_not_offline",
        ),
        (
            "UPDATE local_books SET availability='ready'; DELETE FROM spine_items",
            "book_not_offline",
        ),
    ] {
        db.execute_batch(sql)?;
        assert_eq!(
            pack(&db, root, "b", Format::Epub).unwrap_err().to_string(),
            code
        );
    }
    assert!(
        !root.join("share-cache").exists()
            || std::fs::read_dir(root.join("share-cache"))?
                .next()
                .is_none()
    );
    Ok(())
}

#[test]
fn compressed_personal_and_offline_books_keep_epub_text() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let db = setup(temp.path())?;
    db.execute_batch("DELETE FROM spine_images")?;
    db.execute("UPDATE spine_items SET paragraphs_json=NULL,html=NULL,content_codec='deflate_v1',paragraphs_blob=?", [deflate("[\"压缩后的段落\"]")?])?;
    for source in ["reading_book", "local", "personal_cloud"] {
        db.execute(
            "UPDATE local_books SET source_kind=?, enrolled=?",
            params![source, source == "reading_book"],
        )?;
        let file = pack(&db, temp.path(), "b", Format::Epub)?;
        let mut zip = zip::ZipArchive::new(File::open(&file)?)?;
        let mut chapter = String::new();
        zip.by_name("OEBPS/chapter0.xhtml")?
            .read_to_string(&mut chapter)?;
        assert!(chapter.contains("压缩后的段落"));
        assert!(
            std::fs::read_to_string(pack(&db, temp.path(), "b", Format::Txt)?)?
                .contains("压缩后的段落")
        );
    }
    Ok(())
}

#[cfg(desktop)]
#[test]
fn real_personal_import_exports_original_txt_and_epub() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let mut p = ps_db::Partition::open(&tmp.path().join("personal"), "device")?;
    crate::commands::prepare(&p)?;
    let path = tmp.path().join("sample.txt");
    std::fs::write(&path, "本地导出正文")?;
    let book = ps_importer::import(&mut p, &path, ps_importer::Mode::Copy)?;
    let file = resolver::OriginalFileResolver {
        db: &p.db,
        root: &p.dir,
    }
    .prepare(&book)?;
    assert_eq!(std::fs::read_to_string(file)?, "本地导出正文");
    let txt = pack(&p.db, &p.dir, &book, Format::Txt)?;
    assert!(std::fs::read_to_string(txt)?.contains("本地导出正文"));
    let epub = pack(&p.db, &p.dir, &book, Format::Epub)?;
    let mut zip = zip::ZipArchive::new(File::open(&epub)?)?;
    let mut chapter = String::new();
    zip.by_name("OEBPS/chapter0.xhtml")?
        .read_to_string(&mut chapter)?;
    assert!(chapter.contains("本地导出正文"));
    Ok(())
}
