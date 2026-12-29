use anyhow::Result;
use ps_db::Partition;
use ps_importer::{
    MAX, MAX_SCAN_DEPTH, Mode, discover_folder, expand_dropped_paths, import, is_ignored_dir_name,
    is_supported_ebook_extension,
};
use std::{
    fs::{self, File},
    io::Write,
    sync::atomic::{AtomicBool, Ordering},
};

#[test]
fn discovery_filters_extensions_and_stops_at_the_depth_limit() -> Result<()> {
    for ext in [
        "EPUB", "txt", "md", "MarkDown", "cbz", "ZIP", "mobi", "azw3",
    ] {
        assert!(is_supported_ebook_extension(ext));
    }
    for ext in ["", "dat", "BIN", "jpg", "png", "pdf", "exe", "txt.bak"] {
        assert!(!is_supported_ebook_extension(ext));
    }
    for dir in [
        ".git",
        ".DS_Store",
        ".hidden",
        "Node_Modules",
        "__MACOSX",
        "$Recycle.Bin",
        "System Volume Information",
        "lost+found",
    ] {
        assert!(is_ignored_dir_name(dir));
    }
    let t = tempfile::tempdir()?;
    let p = Partition::open(&t.path().join("personal"), "device")?;
    let root = t.path().join("books");
    fs::create_dir(&root)?;
    let mut dir = root.clone();
    for _ in 0..MAX_SCAN_DEPTH {
        dir.push("a");
        fs::create_dir(&dir)?;
    }
    let limit = dir.join("at-limit.txt");
    fs::write(&limit, "included")?;
    fs::create_dir(dir.join("b"))?;
    fs::write(dir.join("b/too-deep.txt"), "excluded")?;
    let result = discover_folder(&p, &root, None, |_, _| {})?;
    assert_eq!(result.files.len(), 1);
    assert_eq!(result.files[0].path, limit.canonicalize()?);
    assert!(discover_folder(&p, &limit, None, |_, _| {}).is_err());
    Ok(())
}

#[test]
fn discovery_honors_cancellation_before_and_during_a_directory() -> Result<()> {
    let t = tempfile::tempdir()?;
    let p = Partition::open(&t.path().join("personal"), "device")?;
    let root = t.path().join("books");
    fs::create_dir(&root)?;
    let cancel = AtomicBool::new(true);
    let error = discover_folder(&p, &root, Some(&cancel), |_, _| unreachable!()).unwrap_err();
    assert_eq!(error.to_string(), "import_cancelled");

    cancel.store(false, Ordering::Relaxed);
    for i in 0..32 {
        fs::write(root.join(format!("{i}.txt")), "book")?;
    }
    let mut progress = Vec::new();
    let error = discover_folder(&p, &root, Some(&cancel), |n, _| {
        progress.push(n);
        cancel.store(true, Ordering::Relaxed);
    })
    .unwrap_err();
    assert_eq!(error.to_string(), "import_cancelled");
    assert_eq!(progress, [16]);
    Ok(())
}

#[test]
fn overlapping_drops_reset_depth_and_share_progress_and_cancellation() -> Result<()> {
    let t = tempfile::tempdir()?;
    let p = Partition::open(&t.path().join("personal"), "device")?;
    let root = t.path().join("root");
    let mut nested = root.clone();
    for _ in 0..MAX_SCAN_DEPTH {
        nested.push("d");
    }
    fs::create_dir_all(nested.join("extra"))?;
    fs::write(nested.join("extra/deep.txt"), "deeper")?;
    for i in 0..15 {
        fs::write(root.join(format!("{i}.txt")), "text")?;
    }
    let paths = [root, nested];
    let mut progress = Vec::new();
    let result = expand_dropped_paths(&p, &paths, None, |n, k| progress.push((n, k)))?;
    assert_eq!(progress, [(16, 0)]);
    assert_eq!(result.files[15].relative_path, "extra/deep.txt");
    assert_eq!(result.files[15].top_subfolder.as_deref(), Some("extra"));
    let cancel = AtomicBool::new(false);
    let error = expand_dropped_paths(&p, &paths, Some(&cancel), |_, _| {
        cancel.store(true, Ordering::Relaxed);
    })
    .unwrap_err();
    assert_eq!(error.to_string(), "import_cancelled");
    Ok(())
}

#[test]
fn corrupt_archives_and_empty_packages_have_distinct_errors() -> Result<()> {
    let t = tempfile::tempdir()?;
    let mut p = Partition::open(&t.path().join("personal"), "device")?;
    let path = t.path().join("bad.epub");
    fs::write(&path, b"PK\x03\x04\0")?;
    let error = import(&mut p, &path, Mode::Link).unwrap_err();
    assert!(error.to_string().contains("import_corrupt_archive"));
    let mut zip = zip::ZipWriter::new(File::create(&path)?);
    zip.start_file("book.opf", zip::write::SimpleFileOptions::default())?;
    zip.write_all(b"<package/>")?;
    drop(zip.finish()?);
    let error = import(&mut p, &path, Mode::Link).unwrap_err();
    assert!(error.to_string().contains("import_no_readable_content"));
    assert!(error.to_string().contains("no readable EPUB package"));
    assert!(p.books()?.is_empty());
    Ok(())
}

#[test]
fn oversize_and_zip_bomb_fail_closed() -> Result<()> {
    let t = tempfile::tempdir()?;
    let mut p = Partition::open(&t.path().join("personal"), "device")?;
    let large = t.path().join("too_big.txt");
    File::create(&large)?.set_len(MAX + 1)?;
    assert!(import(&mut p, &large, Mode::Copy).is_err());
    let path = t.path().join("bomb.zip");
    let mut z = zip::ZipWriter::new(File::create(&path)?);
    z.start_file(
        "cover.png",
        zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated),
    )?;
    z.write_all(&vec![0; 2 << 20])?;
    drop(z.finish()?);
    let err = import(&mut p, &path, Mode::Link).unwrap_err();
    assert!(err.to_string().contains("expansion limit"));
    assert!(p.books()?.is_empty());
    Ok(())
}
