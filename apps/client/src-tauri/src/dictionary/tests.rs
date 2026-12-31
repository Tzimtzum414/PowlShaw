use super::*;
#[test]
fn sanitized_markup_preserves_classes_and_only_local_images() {
    let html = sanitize(
        r#"<div class="sense noun"><span class='label' style="color:red" onclick="oops()">word</span><img src="icons/n.png"><img src="https://bad.test/n.png"><a href="javascript:alert(1)">link</a><script>bad()</script></div>"#,
        "id",
    );
    assert!(html.contains("class=\"sense noun\"") && html.contains("class=\"label\""));
    assert!(html.contains("psimg:id/icons/n.png"));
    for bad in ["onclick", "style=", "bad.test", "javascript:", "script>"] {
        assert!(!html.contains(bad));
    }
}

#[test]
fn invalid_index_rolls_back_without_publishing() -> Result<()> {
    let root = tempfile::tempdir()?;
    let input = tempfile::tempdir()?;
    let db = Connection::open_in_memory()?;
    let ifo = input.path().join("bad.ifo");
    fs::write(&ifo, "wordcount=1\nsametypesequence=m")?;
    fs::write(ifo.with_extension("idx"), b"key\0\0\0\0\x10\0\0\0\x03")?;
    fs::write(ifo.with_extension("dict"), "abc")?;
    assert!(import(&db, root.path(), &[ifo], "bad").is_err());
    assert!(list(&db)?.is_empty());
    assert!(
        fs::read_dir(root.path().join("dictionaries"))?
            .next()
            .is_none()
    );
    Ok(())
}

#[test]
fn rejects_archive_traversal_and_caps_suggestions() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = Connection::open_in_memory()?;
    let archive = root.path().join("unsafe.zip");
    let mut zip = zip::ZipWriter::new(File::create(&archive)?);
    zip.start_file("../escape.tsv", zip::write::SimpleFileOptions::default())?;
    zip.write_all(b"bad\tentry")?;
    zip.finish()?;
    assert!(import(&db, root.path(), &[archive], "bad").is_err());
    let tsv = root.path().join("words.tsv");
    fs::write(
        &tsv,
        (0..12)
            .map(|i| format!("test{i}\tvalue\n"))
            .collect::<String>(),
    )?;
    import(&db, root.path(), &[tsv], "words")?;
    assert_eq!(
        lookup(&db, root.path(), "tes")?["suggestions"]
            .as_array()
            .unwrap()
            .len(),
        8
    );
    Ok(())
}
use flate2::{
    Compression,
    write::{GzEncoder, ZlibEncoder},
};
use std::io::Write;

#[test]
fn stardict_plain_gzip_and_archive() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = Connection::open_in_memory()?;
    for wide in [false, true] {
        let input = tempfile::tempdir()?;
        let path = input.path().join("en.ifo");
        fs::write(
            &path,
            format!(
                "StarDict's dict ifo file\nwordcount=1\nsametypesequence=h\nidxoffsetbits={}",
                if wide { 64 } else { 32 }
            ),
        )?;
        let data = b"<b>move</b><script>bad()</script><a href='https://example.com'>link</a>";
        let mut idx = b"run\0".to_vec();
        idx.extend(vec![0; if wide { 8 } else { 4 }]);
        idx.extend((data.len() as u32).to_be_bytes());
        fs::write(path.with_extension("idx"), idx)?;
        let source = if wide {
            let mut gzip = GzEncoder::new(
                File::create(path.with_extension("dict.dz"))?,
                Compression::fast(),
            );
            gzip.write_all(data)?;
            gzip.finish()?;
            let archive = root.path().join("en.zip");
            let mut zip = zip::ZipWriter::new(File::create(&archive)?);
            for f in fs::read_dir(input.path())? {
                let file = f?;
                zip.start_file(
                    file.file_name().to_string_lossy().to_string(),
                    zip::write::SimpleFileOptions::default(),
                )?;
                std::io::copy(&mut File::open(file.path())?, &mut zip)?;
            }
            zip.finish()?;
            archive
        } else {
            fs::write(path.with_extension("dict"), data)?;
            input.path().to_owned()
        };
        let id = import(&db, root.path(), &[source], "star")?;
        let result = lookup(&db, root.path(), "running")?;
        let html = result["results"][0]["html"].as_str().unwrap();
        assert!(html.contains("<b>move") && !html.contains("script") && !html.contains("https:"));
        remove(&db, root.path(), &id)?;
        assert!(!folder(root.path(), &id)?.exists());
    }
    Ok(())
}
#[test]
fn personal_glossaries() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let db = Connection::open_in_memory()?;
    let root = dir.path();
    let mut ids = vec![];
    for (file, text) in [
        ("a.tsv", "run\tone\nrunner\ttwo"),
        ("b.json", r#"{"run":"two"}"#),
        ("c.jsonl", r#"{"word":"run","definition":"three"}"#),
        ("d.json", r#"[["run","four"]]"#),
    ] {
        let path = root.join(file);
        fs::write(&path, text)?;
        ids.push(import(&db, root, &[path], file)?);
    }
    ids.reverse();
    reorder(&db, &ids)?;
    set_enabled(&db, &ids[0], false)?;
    let v = lookup(&db, root, "run")?;
    assert_eq!(v["results"][0]["html"], "three");
    assert_eq!(v["results"].as_array().unwrap().len(), 3);
    assert_eq!(v["suggestions"][1], "runner");
    Ok(())
}

fn block(data: &[u8], codec: u8) -> Vec<u8> {
    let mut out = vec![codec, 0, 0, 0];
    let mut a = 1u32;
    let mut b = 0u32;
    for &v in data {
        a = (a + v as u32) % 65521;
        b = (b + a) % 65521;
    }
    out.extend((b << 16 | a).to_be_bytes());
    match codec {
        1 => {
            out.push(17 + data.len() as u8);
            out.extend(data);
            out.extend([17, 0, 0]);
        }
        2 => {
            let mut z = ZlibEncoder::new(&mut out, Compression::fast());
            z.write_all(data).unwrap();
            z.finish().unwrap();
        }
        _ => out.extend(data),
    }
    out
}
fn synthetic(path: &Path, words: &[(&str, &str)], wide: bool, resource: bool) -> Result<()> {
    let encode = |s: &str| {
        s.encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>()
    };
    let header = encode(&format!(
        "<Dictionary GeneratedByEngineVersion=\"{}\" Encoding=\"UTF-8\" Encrypted=\"0\"/>",
        if wide { "2.0" } else { "1.2" }
    ));
    let mut out = (header.len() as u32).to_be_bytes().to_vec();
    out.extend(header);
    out.extend([0; 4]);
    let number = |n: usize| {
        if wide {
            (n as u64).to_be_bytes().to_vec()
        } else {
            (n as u32).to_be_bytes().to_vec()
        }
    };
    let mut keys = vec![];
    let mut values = vec![];
    for &(key, val) in words {
        keys.extend(number(values.len()));
        if resource {
            keys.extend(encode(key));
            keys.extend([0, 0]);
        } else {
            keys.extend(key.as_bytes());
            keys.push(0);
        }
        values.extend(val.as_bytes());
    }
    let packed = block(&keys, 2);
    let records = block(&values, 1);
    let mut index = number(words.len());
    index.extend(vec![
        0;
        if wide {
            if resource { 8 } else { 6 }
        } else {
            2
        }
    ]);
    index.extend(number(packed.len()));
    index.extend(number(keys.len()));
    out.extend(number(1));
    out.extend(number(words.len()));
    if wide {
        out.extend(number(index.len()));
        index = block(&index, 2);
    }
    out.extend(number(index.len()));
    out.extend(number(packed.len()));
    if wide {
        out.extend([0; 4]);
    }
    out.extend(index);
    out.extend(packed);
    for n in [
        1,
        words.len(),
        if wide { 16 } else { 8 },
        records.len(),
        records.len(),
        values.len(),
    ] {
        out.extend(number(n))
    }
    out.extend(records);
    fs::write(path, out)?;
    Ok(())
}
#[test]
fn mdict_blocks_redirect_cycle_and_resource() -> Result<()> {
    for wide in [false, true] {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let db = Connection::open_in_memory()?;
        let path = root.join("words.mdx");
        synthetic(
            &path,
            &[
                ("a", "@@@LINK=b"),
                ("b", "<b>hello</b><script>oops</script>"),
                ("c", "@@@LINK=c"),
            ],
            wide,
            false,
        )?;
        synthetic(
            &path.with_extension("mdd"),
            &[("\\main.css", "b{color:red}")],
            wide,
            true,
        )?;
        let id = import(&db, root, &[path], "mdict")?;
        assert_eq!(
            lookup(&db, root, "a")?["results"][0]["html"],
            "<b>hello</b>"
        );
        assert_eq!(lookup(&db, root, "c")?["results"], json!([]));
        assert_eq!(resource(root, &id, "main.css")?.1, b"b{color:red}");
        assert!(resource(root, &id, "../main.css").is_err());
    }
    Ok(())
}

#[test]
fn nested_archives_gzip_and_synonyms() -> Result<()> {
    let root = tempfile::tempdir()?;
    let input = tempfile::tempdir()?;
    let dir = input.path().join("nested/subfolder");
    fs::create_dir_all(&dir)?;
    let ifo = dir.join("test.ifo");
    fs::write(&ifo, "\u{feff}wordcount=2\r\nsametypesequence=m\r\n")?;
    let mut idx = GzEncoder::new(
        File::create(ifo.with_extension("idx.gz"))?,
        Compression::fast(),
    );
    idx.write_all(b"run\0\0\0\0\0\0\0\0\x04")?;
    idx.finish()?;
    fs::write(ifo.with_extension("dict"), b"go!\xff")?;
    fs::write(ifo.with_extension("syn"), b"race\0\0\0\0\0")?;
    let archive = root.path().join("nested.zip");
    let mut zip = zip::ZipWriter::new(File::create(&archive)?);
    for file in fs::read_dir(&dir)? {
        let file = file?;
        zip.start_file(
            format!("nested/subfolder/{}", file.file_name().to_string_lossy()),
            zip::write::SimpleFileOptions::default(),
        )?;
        zip.write_all(&fs::read(file.path())?)?;
    }
    for name in [
        "__MACOSX/test.ifo",
        "nested/._test.ifo",
        ".hidden/test.ifo",
        "a/readme.txt",
        "b/readme.txt",
    ] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())?;
        zip.write_all(b"ignore")?;
    }
    zip.finish()?;
    for path in [ifo, input.path().to_owned(), archive] {
        let db = Connection::open_in_memory()?;
        import(&db, root.path(), &[path], "star")?;
        assert_eq!(
            lookup(&db, root.path(), "race")?["results"][0]["html"],
            "<p>go!�</p>"
        );
    }
    Ok(())
}

#[test]
fn mixed_case_header_homographs_shards_and_links() -> Result<()> {
    let root = tempfile::tempdir()?;
    let db = Connection::open_in_memory()?;
    let path = root.path().join("test.mdx");
    synthetic(
        &path,
        &[
            ("alias", "@@@LINK=Term\0"),
            ("term", "first"),
            ("term", "second"),
        ],
        true,
        false,
    )?;
    let data = fs::read(&path)?;
    let old_len = u32::from_be_bytes(data[..4].try_into()?) as usize;
    let header: Vec<u8> =
        "<Dictionary generatedbyengineversion = ' 2.0 ' Encoding='utf8' encrypted='no'/>\0"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
    let mut out = (header.len() as u32).to_be_bytes().to_vec();
    out.extend(header);
    out.extend(&data[4 + old_len..]);
    fs::write(&path, out)?;
    synthetic(
        &path.with_extension("mdd"),
        &[("\\base.css", "b{color:blue}")],
        true,
        true,
    )?;
    synthetic(
        &path.with_extension("1.mdd"),
        &[("\\more.css", "b{color:red}")],
        true,
        true,
    )?;
    let id = import(&db, root.path(), &[path], "test")?;
    let result = lookup(&db, root.path(), "alias")?;
    let html = result["results"][0]["html"].as_str().unwrap();
    assert!(html.contains("first") && html.contains("second"));
    assert_eq!(resource(root.path(), &id, "more.css")?.1, b"b{color:red}");
    assert_eq!(resource(root.path(), &id, "base.css")?.1, b"b{color:blue}");
    let safe = sanitize(
        "<a href='entry://two words'>next</a><a href='https://evil.test'>bad</a>",
        "id",
    );
    assert!(
        safe.contains("entry://two%20words") && !safe.contains("evil.test"),
        "{safe}"
    );
    Ok(())
}
#[test]
fn typed_v3_sections() -> Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("v3.mdx");
    let header: Vec<u8> = "<Dictionary GeneratedByEngineVersion='3.0'/>"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let mut bytes = (header.len() as u32).to_be_bytes().to_vec();
    bytes.extend(header);
    bytes.extend([0; 4]);
    for (kind, data) in [
        (1, b"value".as_slice()),
        (3, b"\0\0\0\0\0\0\0\0word\0".as_slice()),
    ] {
        let mut block = block(data, 2);
        let checksum = super::mdict::adler(&block[8..]);
        block[4..8].copy_from_slice(&checksum.to_be_bytes());
        bytes.extend([kind, 0, 0, 0]);
        bytes.extend((20 + block.len() as u64).to_be_bytes());
        bytes.extend(1u32.to_be_bytes());
        bytes.extend((8 + block.len() as u64).to_be_bytes());
        bytes.extend((data.len() as u32).to_be_bytes());
        bytes.extend((block.len() as u32).to_be_bytes());
        bytes.extend(block);
    }
    fs::write(&path, bytes)?;
    let db = Connection::open_in_memory()?;
    import(&db, root.path(), &[path], "v3")?;
    assert_eq!(
        lookup(&db, root.path(), "word")?["results"][0]["html"],
        "value"
    );
    Ok(())
}
